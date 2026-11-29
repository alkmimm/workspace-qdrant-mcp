//! Prune index documents for git branches that no longer exist.
//!
//! Branch-deletion → document purge is otherwise unwired in this deployment:
//! the file watcher excludes `.git/` (so it never observes a ref deletion), and
//! the `git::branch_lifecycle::BranchEventHandler` pipeline is test-only
//! scaffolding with no runtime consumer. Without this reconciler, every deleted
//! branch leaves its indexed documents orphaned forever — stale-branch
//! accumulation.
//!
//! This closes the gap by comparing the branches present in `tracked_files`
//! against the repository's live local branches and enqueuing `file|delete` for
//! every tracked file on a branch that no longer exists in git. It runs from the
//! same admin/startup reconciliation entry point as the ignore reconciler.
//!
//! ## Branch isolation is safe
//!
//! The file-delete processor reference-counts Qdrant points by `base_point`
//! (see `strategies/processing/file/delete.rs::delete_tracked_file`, which
//! ref-counts via `QueueManager::has_other_references`): deleting a branch's
//! `tracked_files` rows only removes Qdrant points that no other branch
//! (e.g. `main`) still references. A shared point survives until its last
//! referencing branch is gone.
//!
//! ## Safety guards (never over-prune)
//!
//! Branch labels in `tracked_files` are NOT always real branch names: at index
//! time `get_current_branch` falls back to `"main"` when a repo can't be read,
//! so a project's whole corpus can end up labeled under a non-existent branch.
//! Treating branch-absence alone as "safe to delete" once wiped two projects
//! whose content was mislabeled under a bogus `"main"`. The guards below make
//! over-pruning structurally impossible — a lingering stale branch is benign,
//! deleting a real index is not:
//!
//! 1. Path missing, repo unopenable, or zero live branches → skip the project.
//! 2. HEAD branch not in the live set → labels untrustworthy → skip the project.
//! 3. Never prune the project's corpus branch — the largest tracked branch,
//!    unless HEAD's own branch already holds the corpus (see
//!    `branch_prune_policy::elect_primary`).
//! 4. Never prune a branch named `main` or `master` (default-name safety net).
//!
//! Only a branch that is absent from git AND passes all guards is pruned.
//!
//! ## Live-generation coverage (issue #224 stage 3)
//!
//! Guard 5 lives on the DELETE side (`file/delete.rs`): when the pruned branch
//! is a row's ONLY tag and the file is still on disk, the delete is preserved
//! ("mislabeled, not deleted"). That guard was written for a mislabeled CORPUS
//! (guards 1-4's failure mode) but misfires on the Layer-2 multi-generation
//! model, where one path legitimately has several content rows (one per distinct
//! cross-branch content) and the on-disk file is served by the generation tagged
//! with a LIVE branch. Measured 2026-07-15: 1,034 preserves per startup, ~1.7k
//! stale generations kept alive forever while their deletes were re-enqueued
//! every boot.
//!
//! This module computes the missing fact — is this path served by ANOTHER
//! generation carrying a live branch? — while the live set is in hand, and
//! stamps it on the delete (`covered_by_live_generation`). The delete side then
//! preserves ONLY the genuinely-uncovered case (the corpus this guard exists to
//! protect). Deletion of covered generations is gated by
//! `WQM_BRANCH_PRUNE_COVERED_DELETE` (default `dry` — observe, mutate nothing).
//!
//! ## Delete-side contract (this module only enqueues; `file/delete.rs` executes)
//!
//! Each pruned file is enqueued as `file|delete` stamped with
//! [`BRANCH_PRUNE_DELETE_METADATA`] so `process_file_delete` bypasses its
//! "skip a stale delete for a file still on disk" guard — a pruned branch's
//! files usually still exist on the live branch, and without the bypass the
//! delete is skipped, the tag never clears, and every startup re-enqueues it.
//! The delete is reference-counted: it drops the dead branch's tag and removes
//! the shared Qdrant point only when no live branch references it. As a final
//! backstop, `delete_tracked_file` PRESERVES the entry (no deletion) when
//! dropping the branch would empty the set AND the file is still on disk — a
//! present-but-mislabeled file, left for reconciliation to re-tag.
//! See `docs/specs/21-cross-branch-dedup.md` §C.

use std::collections::{hash_map::Entry, HashMap, HashSet};

use futures::TryStreamExt;

use sqlx::SqlitePool;
use tracing::{info, warn};

use super::branch_prune_policy::{elect_primary, trusted_live_branches};
use super::branch_prune_queue::purge_dead_branch_work;
use crate::queue_operations::QueueManager;
use crate::unified_queue_schema::{FilePayload, ItemType, QueueOperation};
use wqm_common::paths::RelativePath;

/// The `reason` token carried in the `metadata` of every `file|delete` enqueued
/// by branch pruning. The file-delete processor matches this exact value.
pub(crate) const BRANCH_PRUNE_REASON: &str = "branch_prune";

/// `metadata` JSON stamped on every `file|delete` enqueued by branch pruning.
///
/// The file-delete processor (`strategies::processing::file::delete`) keys on
/// this to bypass its "file still exists on disk" skip. A pruned branch's tag
/// must be removed even though the file is still present on the live branch:
/// content is shared across branches via `base_point` reference counting, so
/// the shared Qdrant point survives — only the dead branch's tag is dropped.
/// Without the marker these deletes are skipped as "stale", the orphaned branch
/// tags never clear, and every startup re-enqueues the same no-op deletes
/// (defeating the whole purpose of this reconciler and clogging the queue).
pub(crate) const BRANCH_PRUNE_DELETE_METADATA: &str = r#"{"reason":"branch_prune"}"#;

/// `metadata` for a prune delete whose path IS served by another generation
/// carrying a live branch (issue #224 stage 3). Adds
/// `covered_by_live_generation` to the marker above so the delete side can tell
/// a stale Layer-2 generation (safe to remove — the on-disk file stays indexed
/// via the live generation) from a mislabeled corpus (must be preserved).
///
/// Computed here, at enqueue time, because this is where the git live set is
/// available; the queue processor has no repo access. The flag stays valid
/// until processing: a covering generation carries a live tag, so branch
/// pruning never enqueues a delete for it.
pub(crate) const BRANCH_PRUNE_COVERED_DELETE_METADATA: &str =
    r#"{"reason":"branch_prune","covered_by_live_generation":true}"#;

/// Totals returned by [`prune_orphaned_branches`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BranchPruneStats {
    /// Number of orphaned branches for which deletes were enqueued.
    pub branches_pruned: u64,
    /// Number of `file|delete` items enqueued across all pruned branches.
    pub files_enqueued: u64,
    /// Of `files_enqueued`, how many are stale Layer-2 generations whose path is
    /// still served by another generation carrying a live branch (issue #224
    /// stage 3). These are the deletes the on-disk preserve guard has been
    /// no-op'ing forever; they only execute under
    /// `WQM_BRANCH_PRUNE_COVERED_DELETE=on`.
    pub files_covered: u64,
    /// Covered candidates NOT enqueued because the per-run cap was reached
    /// (`WQM_BRANCH_PRUNE_COVERED_CAP`). They are picked up by the next cycle.
    pub files_deferred: u64,
    /// Pending `add`/`update`/`uplift` queue items dropped because their branch
    /// is gone from git (see `branch_prune_queue`).
    pub queue_items_purged: u64,
}

impl BranchPruneStats {
    /// Returns true if any branch was pruned or any dead-branch work dropped.
    pub fn has_changes(&self) -> bool {
        self.branches_pruned > 0 || self.files_enqueued > 0 || self.queue_items_purged > 0
    }
}

/// Per-run ceiling on COVERED deletes (issue #224 stage 3).
///
/// Bounds the blast radius of one prune cycle: if the coverage computation is
/// ever wrong, at most this many stale generations can go before a human sees
/// the counts. Covered candidates beyond the cap are simply not enqueued — the
/// prune repeats on an interval (see `branch_prune_policy::prune_interval`), so
/// they are picked up by the next cycle.
/// Uncovered deletes and multi-tag shrinks are untouched (pre-existing
/// behaviour, not deletion-capable).
///
/// `WQM_BRANCH_PRUNE_COVERED_CAP`: a number (`0` = unlimited); default 500.
#[derive(Debug, Clone, Copy)]
pub(crate) struct CoveredBudget {
    /// Remaining covered enqueues this run; `None` = unlimited.
    remaining: Option<u64>,
    /// Covered candidates skipped because the cap was reached.
    deferred: u64,
}

impl CoveredBudget {
    /// Build from the env knob. Unparsable → the default cap (never unlimited:
    /// a typo must not lift the ceiling).
    pub(crate) fn from_env() -> Self {
        const DEFAULT_CAP: u64 = 500;
        let cap = std::env::var("WQM_BRANCH_PRUNE_COVERED_CAP")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .unwrap_or(DEFAULT_CAP);
        Self::with_cap(cap)
    }

    /// `cap == 0` means unlimited.
    pub(crate) fn with_cap(cap: u64) -> Self {
        Self {
            remaining: (cap > 0).then_some(cap),
            deferred: 0,
        }
    }

    /// Claim one covered enqueue. `false` → the cap is exhausted; the caller
    /// must skip this candidate (counted as deferred).
    pub(crate) fn take(&mut self) -> bool {
        match self.remaining.as_mut() {
            None => true, // unlimited
            Some(0) => {
                self.deferred += 1;
                false
            }
            Some(n) => {
                *n -= 1;
                true
            }
        }
    }

    /// Covered candidates skipped because the cap was reached this run.
    pub(crate) fn deferred(&self) -> u64 {
        self.deferred
    }
}

/// Does another generation of this path carry a live branch?
///
/// `live_generations` are the `file_id`s whose branch set intersects the repo's
/// live branches, for the path being pruned; `this_file_id` is the generation
/// the delete targets. Pure — the whole stage-3 decision in one predicate.
///
/// `true`  → the on-disk file stays indexed via that other generation, so this
///           stale one can go.
/// `false` → nothing else serves the path: preserving is correct (the
///           mislabeled-corpus case guards 1-4 exist for).
pub(crate) fn covered_by_other_live_generation(
    live_generations: Option<&Vec<i64>>,
    this_file_id: i64,
) -> bool {
    live_generations.is_some_and(|gens| gens.iter().any(|&f| f != this_file_id))
}

/// Prune orphaned-branch documents for all active projects.
///
/// Iterates `watch_folders WHERE collection = 'projects' AND enabled = 1`, and
/// for each project enqueues `file|delete` for the tracked files of any branch
/// that no longer exists in the repository's local refs. Per-project failures
/// are logged and skipped — one bad repo never aborts the sweep.
pub async fn prune_orphaned_branches(
    pool: &SqlitePool,
    queue_manager: &std::sync::Arc<QueueManager>,
) -> Result<BranchPruneStats, String> {
    let rows: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT watch_id, tenant_id, path FROM watch_folders \
         WHERE collection = 'projects' AND enabled = 1",
    )
    .fetch_all(pool)
    .await
    .map_err(|e| format!("query active projects: {e}"))?;

    // One budget for the whole run: the cap bounds a cycle, not a project.
    let mut budget = CoveredBudget::from_env();

    let mut totals = BranchPruneStats::default();
    for (watch_id, tenant_id, project_root) in &rows {
        match prune_project_branches(
            pool,
            queue_manager,
            watch_id,
            tenant_id,
            project_root,
            &mut budget,
        )
        .await
        {
            Ok(stats) => {
                totals.branches_pruned += stats.branches_pruned;
                totals.files_enqueued += stats.files_enqueued;
                totals.files_covered += stats.files_covered;
                totals.queue_items_purged += stats.queue_items_purged;
            }
            Err(e) => warn!("[branch_prune] reconciliation failed for {tenant_id}: {e}"),
        }
    }
    totals.files_deferred = budget.deferred();

    if totals.has_changes() {
        info!(
            "[branch_prune] Pruned {} orphaned branch(es), enqueued {} file delete(s), \
             dropped {} pending indexing item(s) of dead branches \
             ({} covered by a live generation — stage 3 candidates, policy={}, capped={}, \
             deferred_to_next_cycle={})",
            totals.branches_pruned,
            totals.files_enqueued,
            totals.queue_items_purged,
            totals.files_covered,
            std::env::var("WQM_BRANCH_PRUNE_COVERED_DELETE").unwrap_or_else(|_| "dry".into()),
            totals.files_deferred > 0,
            totals.files_deferred,
        );
    }
    Ok(totals)
}

/// Prune orphaned branches for a single project.
async fn prune_project_branches(
    pool: &SqlitePool,
    queue_manager: &std::sync::Arc<QueueManager>,
    watch_id: &str,
    tenant_id: &str,
    project_root: &str,
    budget: &mut CoveredBudget,
) -> Result<BranchPruneStats, String> {
    // Taken BEFORE the live set is read: queued work created after it may be
    // for a branch the listing below does not know yet, so it is never purged.
    let cutoff = wqm_common::timestamps::now_utc();
    let Some((live, head)) = trusted_live_branches(project_root, tenant_id) else {
        return Ok(BranchPruneStats::default());
    };

    // Per-branch corpus size, counted in FILES (distinct paths) — never in rows.
    // The branch covering the most files is the project's corpus; a genuinely-
    // deleted feature branch is a minor offshoot, never the bulk. Never prune the
    // corpus branch — this is the primary guard against deleting a mislabeled
    // main index.
    //
    // `COUNT(DISTINCT relative_path)`, not `COUNT(*)`: under Layer 2 a path holds
    // several content generations, so counting ROWS lets a dead branch that
    // accumulated stale generations out-count the real corpus and protect itself
    // FOREVER — and because it is never pruned, no `(path, branch)` delete is
    // issued for it, so the shadowed-holder sweep never reaches its debris
    // either (a closed loop: debris → largest → protected → no delete → debris).
    // Observed live 2026-07-16 (#224): `fix/is-test-lookup-relative-path`, absent
    // from git, held 1908 ROWS over 1859 distinct paths and outranked `main`'s
    // 1869 — the tenant's whole overlap remainder hid behind that guard.
    // Counting distinct paths measures what this guard has always claimed to
    // measure, and keeps the original protection intact: a mislabeled corpus
    // holds ALL of the project's paths, so it stays the largest and stays
    // protected. (Verified read-only across all 10 live watch folders before
    // shipping: the elected branch changed for exactly one — the case above —
    // and every other project, including the mislabel-incident repos
    // example-tool/example-service, elected the same branch as before.)
    let BranchInventory {
        counts,
        live_generations,
    } = branch_inventory(pool, watch_id, &live).await?;
    let primary = elect_primary(&counts, &head);

    let mut stats = BranchPruneStats::default();
    // Queued indexing work for dead branches goes first: a dead branch with
    // pending adds may have no tracked rows yet, so the loop below never sees
    // it. Same guards as the index prune (default names, the corpus branch).
    let protected: Vec<&str> = ["main", "master"].into_iter().chain(primary).collect();
    match purge_dead_branch_work(pool, tenant_id, &live, &protected, &cutoff).await {
        Ok(n) => stats.queue_items_purged = n,
        Err(e) => warn!("[branch_prune] {tenant_id} — queue purge failed (prune continues): {e}"),
    }

    for (branch, _count) in &counts {
        if live.contains(branch) {
            continue; // still a real git branch
        }
        // Safety nets — never delete the corpus or a default-named branch, even
        // when absent from git. A lingering stale branch is benign; deleting a
        // real index is not. Surface the skip so mislabeled corpora are visible.
        if Some(branch.as_str()) == primary {
            info!(
                "[branch_prune] {tenant_id} — branch '{branch}' absent from git but is the \
                 project's largest tracked branch; NOT pruning (likely a mislabeled corpus)"
            );
            continue;
        }
        if branch.as_str() == "main" || branch.as_str() == "master" {
            info!(
                "[branch_prune] {tenant_id} — branch '{branch}' absent from git but is a \
                 default branch name; NOT pruning (safety net)"
            );
            continue;
        }

        let enqueued = enqueue_branch_deletes(
            pool,
            queue_manager,
            watch_id,
            tenant_id,
            branch.as_str(),
            &live_generations,
            budget,
        )
        .await?;
        if enqueued.total > 0 {
            info!(
                "[branch_prune] {tenant_id} — branch '{branch}' no longer in git; \
                 enqueued {} file delete(s) ({} covered by a live generation)",
                enqueued.total, enqueued.covered
            );
            stats.branches_pruned += 1;
            stats.files_enqueued += enqueued.total;
            stats.files_covered += enqueued.covered;
        }
    }
    Ok(stats)
}

struct BranchInventory {
    counts: Vec<(String, i64)>,
    live_generations: HashMap<String, Vec<i64>>,
}

/// Count distinct paths per branch and collect the live generations in one
/// index-ordered pass. Identical JSON branch sets are decoded once per project.
async fn branch_inventory(
    pool: &SqlitePool,
    watch_id: &str,
    live: &HashSet<String>,
) -> Result<BranchInventory, String> {
    let mut rows = sqlx::query_as::<_, (i64, String, String)>(
        "SELECT file_id, relative_path, branches FROM tracked_files
         WHERE watch_folder_id = ?1 ORDER BY relative_path",
    )
    .bind(watch_id)
    .fetch(pool);

    let mut branch_sets = HashMap::new();
    let mut counts: HashMap<String, (i64, usize)> = HashMap::new();
    let mut live_generations: HashMap<String, Vec<i64>> = HashMap::new();
    let mut last_path = None;
    let mut path_number = 0;

    while let Some((file_id, path, encoded)) = rows
        .try_next()
        .await
        .map_err(|e| format!("query tracked branches: {e}"))?
    {
        if last_path.as_deref() != Some(path.as_str()) {
            path_number += 1;
            last_path = Some(path.clone());
        }
        let (branches, has_live) = match branch_sets.entry(encoded) {
            Entry::Occupied(e) => e.into_mut(),
            Entry::Vacant(e) => {
                // Fail closed: malformed branch data cannot elect a corpus or
                // justify deleting a generation.
                let branches: Vec<String> = serde_json::from_str(e.key())
                    .map_err(|e| format!("decode tracked branches: {e}"))?;
                let has_live = branches.iter().any(|b| live.contains(b));
                e.insert((branches, has_live))
            }
        };
        for branch in branches.iter() {
            match counts.get_mut(branch) {
                Some((count, seen_path)) if *seen_path != path_number => {
                    *count += 1;
                    *seen_path = path_number;
                }
                Some(_) => {}
                None => {
                    counts.insert(branch.clone(), (1, path_number));
                }
            }
        }
        if *has_live {
            live_generations.entry(path).or_default().push(file_id);
        }
    }
    let mut counts: Vec<_> = counts
        .into_iter()
        .map(|(branch, (count, _))| (branch, count))
        .collect();
    // Preserve the deterministic branch order when the delete budget is capped.
    counts.sort_unstable_by(|a, b| a.0.cmp(&b.0));
    Ok(BranchInventory {
        counts,
        live_generations,
    })
}

/// Enqueue tally for one pruned branch.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
struct EnqueueTally {
    /// All `file|delete` items enqueued for the branch.
    total: u64,
    /// Of those, the ones stamped `covered_by_live_generation` (stage 3).
    covered: u64,
}

/// Enqueue a `file|delete` for every tracked file on `branch`.
///
/// Mirrors the branch-switch / folder-delete enqueue path: `ItemType::File` +
/// `QueueOperation::Delete` with the branch set, so the unified queue processor
/// performs the branch-safe, reference-counted purge of Qdrant points,
/// `tracked_files`, FTS5 entries, graph edges, and keyword extractions.
async fn enqueue_branch_deletes(
    pool: &SqlitePool,
    queue_manager: &std::sync::Arc<QueueManager>,
    watch_id: &str,
    tenant_id: &str,
    branch: &str,
    live_generations: &HashMap<String, Vec<i64>>,
    budget: &mut CoveredBudget,
) -> Result<EnqueueTally, String> {
    let files: Vec<(i64, String)> = sqlx::query_as(
        "SELECT file_id, relative_path FROM tracked_files \
         WHERE watch_folder_id = ?1 \
           AND EXISTS (SELECT 1 FROM json_each(branches) WHERE value = ?2)",
    )
    .bind(watch_id)
    .bind(branch)
    .fetch_all(pool)
    .await
    .map_err(|e| format!("query branch files: {e}"))?;

    let mut tally = EnqueueTally::default();
    for (file_id, rel) in files {
        let rel_path = match RelativePath::from_user_input(&rel) {
            Ok(r) => r,
            Err(e) => {
                warn!("[branch_prune] invalid relative_path {rel:?}: {e}");
                continue;
            }
        };
        let payload_json = build_prune_delete_payload(&rel_path, branch)?;

        // Stage 3: tell the delete side whether another generation on a live
        // branch still serves this path. Only that fact distinguishes a stale
        // Layer-2 generation from the mislabeled corpus the preserve guard
        // protects. The `branches`-set arithmetic itself stays on the delete
        // side (it re-reads the row under its own transaction).
        let covered = covered_by_other_live_generation(live_generations.get(&rel), file_id);
        // Per-run ceiling on the deletion-capable class only: skip (defer to the
        // next cycle) rather than enqueue once the cap is spent. Uncovered
        // deletes keep flowing — they are no-ops under the preserve guard.
        if covered && !budget.take() {
            continue;
        }
        let metadata = if covered {
            BRANCH_PRUNE_COVERED_DELETE_METADATA
        } else {
            BRANCH_PRUNE_DELETE_METADATA
        };

        match queue_manager
            .enqueue_unified(
                ItemType::File,
                QueueOperation::Delete,
                tenant_id,
                "projects",
                &payload_json,
                Some(branch),
                Some(metadata),
            )
            .await
        {
            Ok(_) => {
                tally.total += 1;
                if covered {
                    tally.covered += 1;
                }
            }
            Err(e) => warn!("[branch_prune] enqueue delete failed for {rel}: {e}"),
        }
    }
    Ok(tally)
}

/// `FilePayload` JSON for one pruned file, with the pruned branch carried IN
/// the payload.
///
/// The idempotency key hashes `item_type|op|tenant|collection|payload_json`
/// but NOT the item's `branch` column, so without this field the same-path
/// deletes this module enqueues for DIFFERENT dead branches in one run all
/// collide on one key and `INSERT OR IGNORE` swallows every insert after the
/// first — mass dead-branch cleanup advanced one branch per path per startup
/// (observed live 2026-07-16: a boot logged "enqueued 17,033" while only ~2k
/// rows actually entered the queue). Extra payload fields are the established
/// convention here (`ignore_enqueue::build_payload` ships `reason` the same
/// way); `FilePayload`'s serde ignores unknown fields, and the delete
/// executor keeps reading the item's `branch` COLUMN — this field exists only
/// to differentiate the key, never as a second source of truth.
pub(crate) fn build_prune_delete_payload(
    rel_path: &RelativePath,
    branch: &str,
) -> Result<String, String> {
    let payload = FilePayload {
        file_path: rel_path.clone(),
        file_type: None,
        file_hash: None,
        size_bytes: None,
        old_path: None,
    };
    let mut value =
        serde_json::to_value(&payload).map_err(|e| format!("serialize FilePayload: {e}"))?;
    value
        .as_object_mut()
        .ok_or_else(|| "FilePayload did not serialize to a JSON object".to_string())?
        .insert(
            "pruned_branch".to_string(),
            serde_json::Value::String(branch.to_string()),
        );
    serde_json::to_string(&value).map_err(|e| format!("serialize payload value: {e}"))
}

#[cfg(test)]
mod tests {
    use super::{build_prune_delete_payload, elect_primary};
    use crate::unified_queue_schema::FilePayload;
    use wqm_common::hashing::generate_idempotency_key;
    use wqm_common::paths::RelativePath;
    use wqm_common::queue_types::{ItemType, QueueOperation};

    /// The query itself, against the production DDL: it must count FILES, not
    /// ROWS. Reproduces the live shape — a dead branch with several generations
    /// of ONE path vs `main` with two paths. By rows the dead branch wins (3 > 2)
    /// and protects itself forever; by distinct paths `main` wins (2 > 1) and the
    /// dead branch becomes prunable.
    #[tokio::test]
    async fn branch_file_counts_counts_files_not_generations() {
        use crate::tracked_files_schema::CREATE_TRACKED_FILES_V41_SQL;
        use crate::watch_folders_schema::CREATE_WATCH_FOLDERS_SQL;
        use sqlx::sqlite::SqlitePoolOptions;

        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .expect("in-memory pool");
        sqlx::query(CREATE_WATCH_FOLDERS_SQL)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(CREATE_TRACKED_FILES_V41_SQL)
            .execute(&pool)
            .await
            .unwrap();

        let now = "2026-07-16T00:00:00Z";
        sqlx::query(
            "INSERT INTO watch_folders (watch_id, path, collection, tenant_id, enabled, created_at, updated_at)
             VALUES ('w1', '/tmp/p', 'projects', 't1', 1, ?1, ?1)",
        )
        .bind(now)
        .execute(&pool)
        .await
        .unwrap();

        // (relative_path, file_hash, branches) — UNIQUE is (wf, path, hash), so
        // three generations of a.rs are three legitimate rows.
        let rows = [
            ("a.rs", "h1", r#"["dead"]"#),
            ("a.rs", "h2", r#"["dead"]"#),
            ("a.rs", "h3", r#"["dead","main","main"]"#),
            ("b.rs", "h4", r#"["main"]"#),
        ];
        for (rel, hash, branches) in rows {
            sqlx::query(
                "INSERT INTO tracked_files
                 (watch_folder_id, relative_path, branches, file_mtime, file_hash,
                  collection, created_at, updated_at)
                 VALUES ('w1', ?1, ?2, ?3, ?4, 'projects', ?3, ?3)",
            )
            .bind(rel)
            .bind(branches)
            .bind(now)
            .bind(hash)
            .execute(&pool)
            .await
            .unwrap();
        }

        let inventory = super::branch_inventory(&pool, "w1", &["main".to_owned()].into())
            .await
            .unwrap();
        let counts = inventory.counts;
        assert_eq!(inventory.live_generations["a.rs"], vec![3]);
        assert_eq!(inventory.live_generations["b.rs"], vec![4]);
        let get = |b: &str| counts.iter().find(|(n, _)| n == b).map(|(_, c)| *c);
        assert_eq!(
            get("dead"),
            Some(1),
            "dead covers ONE file across 3 generations"
        );
        assert_eq!(get("main"), Some(2), "main covers two files");

        // Guard 3's verdict: main is the corpus, so the dead branch is prunable.
        assert_eq!(elect_primary(&counts, "main"), Some("main"));

        sqlx::query("UPDATE tracked_files SET branches = 'invalid' WHERE file_id = 3")
            .execute(&pool)
            .await
            .unwrap();
        assert!(
            super::branch_inventory(&pool, "w1", &["main".to_owned()].into())
                .await
                .is_err()
        );
    }

    fn key_for(payload_json: &str) -> String {
        generate_idempotency_key(
            ItemType::File,
            QueueOperation::Delete,
            "tenant-1",
            "projects",
            payload_json,
        )
        .expect("key")
    }

    #[test]
    fn pruned_branch_differentiates_same_path_keys_across_branches() {
        // The live failure: one prune run enumerates many dead branches, each
        // holding the same path. Every per-branch delete must get its own
        // idempotency key or INSERT OR IGNORE keeps only the first.
        let rel = RelativePath::from_user_input("src/tools/grep.ts").unwrap();
        let a = build_prune_delete_payload(&rel, "feat/dead-a").unwrap();
        let b = build_prune_delete_payload(&rel, "feat/dead-b").unwrap();
        assert_ne!(a, b, "payloads must differ per pruned branch");
        assert_ne!(
            key_for(&a),
            key_for(&b),
            "keys must differ per pruned branch"
        );

        // Same (path, branch) stays idempotent across runs.
        let a_again = build_prune_delete_payload(&rel, "feat/dead-a").unwrap();
        assert_eq!(key_for(&a), key_for(&a_again));
    }

    #[test]
    fn pruned_branch_payload_round_trips_through_file_payload() {
        // Consumer contract: the delete side deserializes the payload as
        // FilePayload — the extra field must be ignored, not rejected, and
        // the path must survive intact (same mechanism ignore_enqueue's
        // `reason` field relies on).
        let rel = RelativePath::from_user_input("proto/sector.proto").unwrap();
        let json = build_prune_delete_payload(&rel, "fix/dead-branch").unwrap();
        assert!(json.contains(r#""pruned_branch":"fix/dead-branch""#));

        let parsed: FilePayload = serde_json::from_str(&json).expect("FilePayload ignores extras");
        assert_eq!(parsed.file_path.as_str(), "proto/sector.proto");
    }

    #[test]
    fn pruned_branch_field_is_additive_only() {
        // The builder must not perturb any other field of the encoding: the
        // JSON minus `pruned_branch` parses back to exactly the bare payload
        // (guards the keys of every OTHER producer, which stay on the
        // field-free encoding).
        let rel = RelativePath::from_user_input("docker-compose.yml").unwrap();
        let json = build_prune_delete_payload(&rel, "feat/x").unwrap();
        let mut value: serde_json::Value = serde_json::from_str(&json).unwrap();
        value.as_object_mut().unwrap().remove("pruned_branch");

        let bare = FilePayload {
            file_path: rel,
            file_type: None,
            file_hash: None,
            size_bytes: None,
            old_path: None,
        };
        let bare_value = serde_json::to_value(&bare).expect("serialize bare payload");
        assert_eq!(value, bare_value);
    }
}
