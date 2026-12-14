//! Enqueue side of branch pruning: ONE `file|delete` per tracked row, carrying
//! every dead branch that row holds.
//!
//! A prune delete ends in one Qdrant write on the row's points: a `set_payload`
//! that shrinks their `branch` array, or a delete when no tag is left. Qdrant
//! (1.20) applies a `set_payload` to a point of a non-appendable segment by
//! COPYING the point — vectors and payload — into an appendable segment and
//! marking the old copy deleted, whether or not the field is indexed. Each copy
//! feeds the optimizer: the appendable segment is indexed every ~10 MB, and the
//! new segment pushes the count past the target, so a merge rewrites the
//! smallest big segment (1.3–2 GB on tecsul).
//!
//! Pruned one `(path, branch)` per item, a row tagged by ten dead branches was
//! copied ten times. Measured 2026-12-14 on tecsul: 88,810 queued deletes over
//! 8,427 rows — 2.28M point copies, twice the whole collection — and qdrant
//! rewriting ~12 GB per 500-delete cycle. One item per row strips all its dead
//! tags in one write (140k copies for the same end state), and a row held only
//! by dead branches is deleted outright, with no copy at all.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use futures::TryStreamExt;
use sqlx::SqlitePool;
use tracing::warn;

use super::branch_prune::{BRANCH_PRUNE_COVERED_DELETE_METADATA, BRANCH_PRUNE_DELETE_METADATA};
use crate::queue_operations::QueueManager;
use crate::unified_queue_schema::{FilePayload, ItemType, QueueOperation};
use wqm_common::paths::RelativePath;

/// Payload field listing every dead branch a row-level prune delete strips.
/// Present only when there are two or more; the item's `branch` column is the
/// first of them, so a single-branch delete keeps its historical encoding.
pub(crate) const PRUNED_BRANCHES_FIELD: &str = "pruned_branches";

/// Per-run ceiling on COVERED deletes (issue #224 stage 3).
///
/// Bounds the blast radius of one prune cycle: if the coverage computation is
/// ever wrong, at most this many stale generations can go before a human sees
/// the counts. Covered candidates beyond the cap are simply not enqueued — the
/// prune repeats on an interval (see `branch_prune_policy::prune_interval`), so
/// they are picked up by the next cycle. The unit is a ROW (one content
/// generation, one Qdrant write), whatever number of dead tags it carries.
/// Uncovered deletes are untouched (pre-existing behaviour, not
/// deletion-capable).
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

/// What one project's enqueue pass did.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(crate) struct RowEnqueue {
    /// `file|delete` items enqueued — one per row.
    pub total: u64,
    /// Of those, the ones stamped `covered_by_live_generation` (stage 3).
    pub covered: u64,
    /// Dead-branch tags those items strip (`>= total`).
    pub tags: u64,
    /// Rows enqueued per dead branch.
    pub per_branch: BTreeMap<String, u64>,
}

/// The tags of one row that are being pruned, sorted and deduplicated.
pub(crate) fn pruned_branches_of(tags: &[String], prunable: &BTreeSet<String>) -> Vec<String> {
    let dead: BTreeSet<&String> = tags.iter().filter(|t| prunable.contains(*t)).collect();
    dead.into_iter().cloned().collect()
}

/// Enqueue one `file|delete` per tracked row of `watch_id` that holds a branch
/// in `prunable`, stripping all of the row's prunable tags at once.
///
/// Mirrors the branch-switch / folder-delete enqueue path: `ItemType::File` +
/// `QueueOperation::Delete`, so the unified queue processor performs the
/// branch-safe, reference-counted purge of Qdrant points, `tracked_files`,
/// FTS5 entries, graph edges and keyword extractions. Rows are visited in path
/// order, so a capped run takes the same rows on every boot.
pub(crate) async fn enqueue_row_deletes(
    pool: &SqlitePool,
    queue_manager: &QueueManager,
    watch_id: &str,
    tenant_id: &str,
    prunable: &BTreeSet<String>,
    live_generations: &HashMap<String, Vec<i64>>,
    budget: &mut CoveredBudget,
) -> Result<RowEnqueue, String> {
    let candidates = rows_to_prune(pool, watch_id, prunable).await?;
    let mut out = RowEnqueue::default();
    for (file_id, rel, dead) in candidates {
        let rel_path = match RelativePath::from_user_input(&rel) {
            Ok(r) => r,
            Err(e) => {
                warn!("[branch_prune] invalid relative_path {rel:?}: {e}");
                continue;
            }
        };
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
        let payload_json = build_row_prune_delete_payload(&rel_path, &dead)?;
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
                Some(dead[0].as_str()),
                Some(metadata),
            )
            .await
        {
            Ok(_) => {
                out.total += 1;
                out.covered += u64::from(covered);
                out.tags += dead.len() as u64;
                for branch in &dead {
                    *out.per_branch.entry(branch.clone()).or_default() += 1;
                }
            }
            Err(e) => warn!("[branch_prune] enqueue delete failed for {rel}: {e}"),
        }
    }
    Ok(out)
}

/// `(file_id, relative_path, dead tags)` of every row holding a prunable
/// branch, in path order. Read fully before any enqueue: the queue writes to
/// the same database, so no read cursor may stay open across them.
async fn rows_to_prune(
    pool: &SqlitePool,
    watch_id: &str,
    prunable: &BTreeSet<String>,
) -> Result<Vec<(i64, String, Vec<String>)>, String> {
    let mut rows = sqlx::query_as::<_, (i64, String, String)>(
        "SELECT file_id, relative_path, branches FROM tracked_files
         WHERE watch_folder_id = ?1 ORDER BY relative_path, file_id",
    )
    .bind(watch_id)
    .fetch(pool);
    // Identical JSON branch sets are decoded once per project.
    let mut decoded: HashMap<String, Vec<String>> = HashMap::new();
    let mut out = Vec::new();
    while let Some((file_id, rel, encoded)) = rows
        .try_next()
        .await
        .map_err(|e| format!("query tracked branches: {e}"))?
    {
        let dead = match decoded.get(&encoded) {
            Some(dead) => dead.clone(),
            None => {
                // Fail closed: malformed branch data cannot justify a delete.
                let tags: Vec<String> = serde_json::from_str(&encoded)
                    .map_err(|e| format!("decode tracked branches: {e}"))?;
                let dead = pruned_branches_of(&tags, prunable);
                decoded.insert(encoded, dead.clone());
                dead
            }
        };
        if !dead.is_empty() {
            out.push((file_id, rel, dead));
        }
    }
    Ok(out)
}

/// `FilePayload` JSON for one pruned file, with the pruned branch carried IN
/// the payload.
///
/// The idempotency key hashes `item_type|op|tenant|collection|payload_json`
/// but NOT the item's `branch` column, so without this field the same-path
/// deletes enqueued for DIFFERENT dead branches in one run all collide on one
/// key and `INSERT OR IGNORE` swallows every insert after the first — mass
/// dead-branch cleanup advanced one branch per path per startup (observed live
/// 2026-07-16: a boot logged "enqueued 17,033" while only ~2k rows actually
/// entered the queue). Extra payload fields are the established convention
/// here (`ignore_enqueue::build_payload` ships `reason` the same way);
/// `FilePayload`'s serde ignores unknown fields, and the delete executor keeps
/// reading the item's `branch` COLUMN — this field exists only to
/// differentiate the key, never as a second source of truth.
pub(crate) fn build_prune_delete_payload(
    rel_path: &RelativePath,
    branch: &str,
) -> Result<String, String> {
    Ok(prune_payload_value(rel_path, branch)?.to_string())
}

/// Row-level counterpart of [`build_prune_delete_payload`]: `branches` (sorted,
/// non-empty) are all the dead tags of one row. The first rides as
/// `pruned_branch` (and as the item's branch column); two or more are also
/// listed in [`PRUNED_BRANCHES_FIELD`], which the delete side strips in one
/// write. One branch encodes exactly as [`build_prune_delete_payload`].
pub(crate) fn build_row_prune_delete_payload(
    rel_path: &RelativePath,
    branches: &[String],
) -> Result<String, String> {
    let first = branches
        .first()
        .ok_or_else(|| "row prune delete needs at least one branch".to_string())?;
    let mut value = prune_payload_value(rel_path, first)?;
    if branches.len() > 1 {
        value
            .as_object_mut()
            .ok_or_else(|| "FilePayload did not serialize to a JSON object".to_string())?
            .insert(
                PRUNED_BRANCHES_FIELD.to_string(),
                serde_json::json!(branches),
            );
    }
    Ok(value.to_string())
}

fn prune_payload_value(rel_path: &RelativePath, branch: &str) -> Result<serde_json::Value, String> {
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
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rel() -> RelativePath {
        RelativePath::from_user_input("src/a.rs").unwrap()
    }

    fn strings(xs: &[&str]) -> Vec<String> {
        xs.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn pruned_branches_of_keeps_only_prunable_tags_sorted_once() {
        let prunable: BTreeSet<String> = strings(&["b-dead", "a-dead"]).into_iter().collect();
        let tags = strings(&["live", "b-dead", "a-dead", "b-dead"]);
        assert_eq!(
            pruned_branches_of(&tags, &prunable),
            strings(&["a-dead", "b-dead"])
        );
        assert!(pruned_branches_of(&strings(&["live"]), &prunable).is_empty());
    }

    #[test]
    fn row_payload_with_one_branch_is_the_per_branch_payload() {
        assert_eq!(
            build_row_prune_delete_payload(&rel(), &strings(&["gone"])).unwrap(),
            build_prune_delete_payload(&rel(), "gone").unwrap()
        );
    }

    #[test]
    fn row_payload_lists_every_branch_and_keys_apart_from_its_first() {
        let row = build_row_prune_delete_payload(&rel(), &strings(&["a", "b"])).unwrap();
        let value: serde_json::Value = serde_json::from_str(&row).unwrap();
        assert_eq!(value["pruned_branch"], "a");
        assert_eq!(value[PRUNED_BRANCHES_FIELD], serde_json::json!(["a", "b"]));
        // A different payload, hence a different idempotency key from a
        // per-branch delete of `a` still queued by an older daemon.
        assert_ne!(row, build_prune_delete_payload(&rel(), "a").unwrap());
        assert!(build_row_prune_delete_payload(&rel(), &[]).is_err());
    }
}
