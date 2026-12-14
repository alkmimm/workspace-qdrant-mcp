//! Worktree files a branch INHERITS from the trunk instead of tagging.
//!
//! A worktree reconcile tagged the branch on every file of the worktree. On
//! tecsul (2026-12-14), 84% of the tags of non-trunk branches (988,715 of
//! 1,177,391) sat on the trunk's own generation: a typical agent worktree
//! tagged ~6,300 files, ~110k points, to record "same as the trunk". Each tag
//! is a `set_payload` on the generation's points, and Qdrant copies a point
//! out of its indexed segment on every one (copy-on-write); the branch prune
//! copies them again when the worktree goes. 127 worktrees made qdrant write
//! 45–71 GB/h while the collection barely grew.
//!
//! Every read surface already composes a branch's view from its own
//! generations plus the trunk's generation of each path the branch neither
//! holds nor changed (grep, search, list, retrieve through the MCP's fallback
//! guard; the graph through `graph::branch_scope`). So a worktree file whose
//! content IS the trunk's indexed generation needs no tag. Git proves it
//! without reading a byte:
//!
//! - the trunk is followed from git (`git::followed_trunk`), so its
//!   generations are its tip's blobs. A trunk the main folder has checked out
//!   is indexed from that DISK, uncommitted edits included: a worktree there
//!   tags as before;
//! - the path does not differ between the trunk's INDEXED tip and the branch
//!   tip (`indexed_tip::trunk_changed_paths`, the diff every fill-in makes);
//! - it is clean in the worktree (`git status`): uncommitted content is the
//!   branch's own and is indexed as before;
//! - the branch holds no generation of it (its own generation wins in every
//!   read), and the trunk holds exactly one: the content of its blob at that
//!   indexed tip. `indexed_tip` only says the queue drained; an item that
//!   failed, or one that ran before the tip was promoted, leaves the trunk
//!   holding other content, and a branch inheriting it would read the wrong
//!   bytes;
//! - the trunk is not moving it: no queue item of the trunk is pending on it,
//!   and it does not differ between the indexed tip and the trunk's ref. A
//!   move's plan names its heirs when it is made (`tip_heirs`); a branch that
//!   began to inherit after that would be left out, and read nothing once the
//!   trunk's tag went.
//!
//! When the trunk later moves such a path, the branch tip follower hands the
//! old generation to the branches inheriting it, in the same write that takes
//! the trunk's tag off it (`tip_heirs`): inherit before the move. A path held
//! back by any rule above is tagged as before: the cost of a wrong guess is a
//! copy, never a branch reading the wrong content.
//!
//! The way back is covered too. A branch that held its own generation of a
//! path and then returned to the trunk's content (a revert) kept its tag on
//! the old generation: the bulk, the baseline and the divergent sets all skip
//! a path the branch holds, and a revert is no change since the fork. Every
//! read of the branch served the content it no longer had. When the trunk's
//! one generation is the branch's content under the same rules, such a tag is
//! released (the prune's per-branch delete, covered by the trunk's generation)
//! and the branch inherits again. Only under
//! `WQM_BRANCH_PRUNE_COVERED_DELETE=on`: under `dry` the delete side would
//! keep the generation and log, and the next reconcile would enqueue the same
//! no-op again.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use sqlx::SqlitePool;
use tracing::{debug, info, warn};
use wqm_common::constants::COLLECTION_PROJECTS;
use wqm_common::paths::RelativePath;

use crate::queue_operations::QueueManager;
use crate::startup::reconciliation::branch_prune::{
    build_prune_delete_payload, BRANCH_PRUNE_COVERED_DELETE_METADATA,
};
use crate::strategies::processing::file::{covered_delete_policy, CoveredDeletePolicy};
use crate::unified_queue_schema::{ItemType, QueueOperation};

use super::indexed_tip;
use super::worktree_inherit_git::compare_off_runtime;
use super::worktree_membership::WorktreeRef;

/// SQLite's bound-parameter ceiling is 999; stay well under it.
const CHUNK: usize = 400;

/// What a worktree branch reads through the trunk instead of tagging.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct Inherited {
    /// Paths it inherits: never tagged.
    pub(super) inherit: HashSet<String>,
    /// Paths it holds an outdated generation of and returns to inheriting.
    pub(super) release: HashSet<String>,
}

impl Inherited {
    /// Every path no other reconcile set may touch.
    pub(super) fn settled(&self) -> HashSet<String> {
        self.inherit.union(&self.release).cloned().collect()
    }
}

/// The worktree paths `target.branch` reads through the trunk fill-in. Empty
/// whenever any input is unknown, so the reconcile tags as before.
pub(super) async fn inherited_paths(pool: &SqlitePool, target: &WorktreeRef<'_>) -> Inherited {
    let main_root = PathBuf::from(target.main_project_root);
    let Some(trunk) = crate::git::followed_trunk(&main_root) else {
        return Inherited::default();
    };
    if trunk.name == target.branch {
        return Inherited::default();
    }
    let watch = target.main_watch_folder_id;
    let indexed = indexed_tip::stored_tips(pool, watch, &trunk.name)
        .await
        .ok()
        .and_then(|s| s.indexed);
    let (Ok(trunk_gens), Ok(held), Ok(pending)) = (
        generations_held_by(pool, watch, &trunk.name).await,
        paths_held_by(pool, watch, target.branch).await,
        pending_paths(pool, target.tenant_id, &trunk.name).await,
    ) else {
        return Inherited::default();
    };
    // A path the trunk's queue is still working on is never hashed: it is not
    // a candidate.
    let candidates: Vec<String> = trunk_gens
        .keys()
        .filter(|p| !pending.contains(*p))
        .cloned()
        .collect();
    let compared = compare_off_runtime(
        main_root,
        trunk.name.clone(),
        target.branch.to_string(),
        PathBuf::from(target.wt_root),
        indexed.clone(),
        trunk.tip,
        candidates,
    )
    .await;
    let Some(cmp) = compared else {
        debug!(
            "worktree inherit: git could not compare '{}' with the trunk",
            target.branch
        );
        return Inherited::default();
    };
    let pinned_trunk = trunk_at_pin(&trunk_gens, &cmp.pinned_hashes);
    let release = if releases_enabled() {
        let back: Vec<String> = held.intersection(&pinned_trunk).cloned().collect();
        match outdated_holdings(pool, watch, &trunk.name, target.branch, &back).await {
            Ok(r) => r,
            Err(e) => {
                warn!("worktree inherit: '{}': {}", target.branch, e);
                HashSet::new()
            }
        }
    } else {
        HashSet::new()
    };
    let inherited = select_inherited(pinned_trunk, &cmp.unsettled, &cmp.dirty, &held);
    if !inherited.is_empty() || !release.is_empty() {
        info!(
            "worktree inherit: {} file(s) of '{}' are the trunk's '{}' content at {}; \
             read through the trunk, not tagged ({} released back to it; worktree {})",
            inherited.len(),
            target.branch,
            trunk.name,
            indexed.as_deref().unwrap_or("its ref"),
            release.len(),
            target.wt_root
        );
    }
    Inherited {
        inherit: inherited,
        release,
    }
}

/// The trunk's paths whose one generation is the content of their blob at
/// the pinned tip. `pinned_hashes` holds only settled, clean candidates, so
/// every path here is one a branch may inherit or be released back to.
fn trunk_at_pin(
    trunk_gens: &HashMap<String, HashSet<String>>,
    pinned_hashes: &HashMap<String, String>,
) -> HashSet<String> {
    trunk_gens
        .iter()
        .filter(|(path, gens)| {
            gens.len() == 1 && pinned_hashes.get(*path).is_some_and(|h| gens.contains(h))
        })
        .map(|(path, _)| path.clone())
        .collect()
}

#[cfg(test)]
thread_local! {
    /// Tests pin the policy per thread: the process-wide one is read once.
    pub(super) static RELEASES_ENABLED: std::cell::Cell<Option<bool>> =
        const { std::cell::Cell::new(None) };
}

/// Whether a release may be enqueued: the delete side applies it only under
/// `WQM_BRANCH_PRUNE_COVERED_DELETE=on`.
fn releases_enabled() -> bool {
    #[cfg(test)]
    if let Some(on) = RELEASES_ENABLED.with(|c| c.get()) {
        return on;
    }
    covered_delete_policy() == CoveredDeletePolicy::On
}

/// Of `paths` (held by `branch`, same content as the trunk's indexed tip),
/// those where no generation `branch` holds is one the trunk holds: the
/// branch's tag sits on content it no longer has.
async fn outdated_holdings(
    pool: &SqlitePool,
    watch_folder_id: &str,
    trunk: &str,
    branch: &str,
    paths: &[String],
) -> Result<HashSet<String>, sqlx::Error> {
    // Per path: (hashes the branch holds, hashes the trunk holds).
    let mut held: HashMap<String, (HashSet<String>, HashSet<String>)> = HashMap::new();
    for chunk in paths.chunks(CHUNK) {
        let marks = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "SELECT relative_path, file_hash, branches FROM tracked_files
              WHERE watch_folder_id = ? AND relative_path IN ({marks})"
        );
        let mut query = sqlx::query_as::<_, (String, String, String)>(&sql).bind(watch_folder_id);
        for path in chunk {
            query = query.bind(path);
        }
        for (path, hash, branches) in query.fetch_all(pool).await? {
            let tags: Vec<String> = serde_json::from_str(&branches).unwrap_or_default();
            let entry = held.entry(path).or_default();
            if tags.iter().any(|b| b == branch) {
                entry.0.insert(hash.clone());
            }
            if tags.iter().any(|b| b == trunk) {
                entry.1.insert(hash);
            }
        }
    }
    Ok(held
        .into_iter()
        .filter(|(_, (own, trunk))| !own.is_empty() && !trunk.is_empty() && own.is_disjoint(trunk))
        .map(|(path, _)| path)
        .collect())
}

/// Release `target.branch`'s tag on each of `paths`: the branch prune's
/// per-branch delete, covered by the trunk's generation that serves the path.
/// Returns the items enqueued.
pub(super) async fn enqueue_releases(
    queue_manager: &QueueManager,
    target: &WorktreeRef<'_>,
    paths: &HashSet<String>,
) -> usize {
    let mut sorted: Vec<&String> = paths.iter().collect();
    sorted.sort();
    let mut n = 0usize;
    for rel in sorted {
        let payload = RelativePath::from_user_input(rel)
            .map_err(|e| e.to_string())
            .and_then(|p| build_prune_delete_payload(&p, target.branch));
        let payload = match payload {
            Ok(p) => p,
            Err(e) => {
                warn!(
                    "worktree inherit: release {} on '{}': {}",
                    rel, target.branch, e
                );
                continue;
            }
        };
        match queue_manager
            .enqueue_unified(
                ItemType::File,
                QueueOperation::Delete,
                target.tenant_id,
                COLLECTION_PROJECTS,
                &payload,
                Some(target.branch),
                Some(BRANCH_PRUNE_COVERED_DELETE_METADATA),
            )
            .await
        {
            Ok((_, true)) => n += 1,
            Ok((_, false)) => {}
            Err(e) => warn!(
                "worktree inherit: release {} on '{}': {}",
                rel, target.branch, e
            ),
        }
    }
    n
}

/// The trunk's paths the branch neither changed (committed or not) nor holds.
pub(super) fn select_inherited(
    trunk_held: HashSet<String>,
    changed: &HashSet<String>,
    dirty: &HashSet<String>,
    held: &HashSet<String>,
) -> HashSet<String> {
    trunk_held
        .into_iter()
        .filter(|p| !changed.contains(p) && !dirty.contains(p) && !held.contains(p))
        .collect()
}

/// Per path the trunk holds a generation of, the content hashes it holds.
async fn generations_held_by(
    pool: &SqlitePool,
    watch_folder_id: &str,
    trunk: &str,
) -> Result<HashMap<String, HashSet<String>>, sqlx::Error> {
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT relative_path, file_hash FROM tracked_files
         WHERE watch_folder_id = ?1
           AND EXISTS (SELECT 1 FROM json_each(branches) WHERE value = ?2)",
    )
    .bind(watch_folder_id)
    .bind(trunk)
    .fetch_all(pool)
    .await?;
    let mut out: HashMap<String, HashSet<String>> = HashMap::new();
    for (path, hash) in rows {
        out.entry(path).or_default().insert(hash);
    }
    Ok(out)
}

/// The paths a pending or in-progress queue item of `branch` covers: a move
/// in flight, whose heirs were named before this reconcile.
async fn pending_paths(
    pool: &SqlitePool,
    tenant_id: &str,
    branch: &str,
) -> Result<HashSet<String>, sqlx::Error> {
    let rows: Vec<(String,)> = sqlx::query_as(
        "SELECT DISTINCT file_path FROM unified_queue
         WHERE tenant_id = ?1 AND branch = ?2 AND file_path IS NOT NULL
           AND status IN ('pending', 'in_progress')",
    )
    .bind(tenant_id)
    .bind(branch)
    .fetch_all(pool)
    .await?;
    Ok(rows.into_iter().map(|(p,)| p).collect())
}

/// Every distinct path `branch` holds a generation of under `watch_folder_id`.
async fn paths_held_by(
    pool: &SqlitePool,
    watch_folder_id: &str,
    branch: &str,
) -> Result<HashSet<String>, sqlx::Error> {
    let rows: Vec<(String,)> = sqlx::query_as(
        "SELECT DISTINCT relative_path FROM tracked_files
         WHERE watch_folder_id = ?1
           AND EXISTS (SELECT 1 FROM json_each(branches) WHERE value = ?2)",
    )
    .bind(watch_folder_id)
    .bind(branch)
    .fetch_all(pool)
    .await?;
    Ok(rows.into_iter().map(|(p,)| p).collect())
}
