//! The trunk tip the index HOLDS, as opposed to the one its ref names now.
//!
//! A branch view fills unchanged paths in from the trunk's generation: a path
//! the branch holds no generation of, and that git reports unchanged between
//! the trunk and the branch, reads the trunk's copy (`graph::branch_scope`,
//! the MCP server's fallback guard, and the worktree reconcile's inherited
//! set). A linked worktree branch inherits that way every file it shares with
//! the trunk, instead of tagging it (measured 2026-12-14 on tecsul: 84% of the
//! tags of non-trunk branches sat on the trunk's own generation).
//!
//! Comparing against the trunk REF breaks that for a while after every fetch:
//! `origin/<trunk>` already names the new tip, but the index still holds the
//! old version of every path the move changed until the branch tip follower's
//! items are processed (a pass every 120 s, plus the queue, ~30 min behind on
//! tecsul that day). A branch inheriting such a path is told "changed: the
//! trunk's copy is not yours" while its own copy is precisely the old version
//! the index still holds, and the path drops out of every read on that branch.
//!
//! The follower records, per (main watch folder, branch), `enqueued_tip` — the
//! last tip whose whole plan entered the queue — and promotes it to
//! `indexed_tip` once the queue holds no pending or in-progress item of that
//! tenant and branch. The fill-in diffs compare against `indexed_tip`; with no
//! row (a trunk the follower does not hold, or not yet promoted) against the
//! ref, as before.

use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;

use sqlx::SqlitePool;

/// The follower's tips table (schema v52).
pub const CREATE_BRANCH_TIPS_SQL: &str = "CREATE TABLE IF NOT EXISTS branch_tips (
    watch_folder_id TEXT NOT NULL REFERENCES watch_folders(watch_id) ON DELETE CASCADE,
    branch TEXT NOT NULL,
    enqueued_tip TEXT,
    indexed_tip TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (watch_folder_id, branch)
)";

/// What the follower last recorded for one branch.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct StoredTips {
    /// The last tip whose whole plan entered the queue.
    pub(crate) enqueued: Option<String>,
    /// The last tip whose whole plan the queue has processed.
    pub(crate) indexed: Option<String>,
}

/// The recorded tips of `branch` under `watch_folder_id` (empty when none).
pub(crate) async fn stored_tips(
    pool: &SqlitePool,
    watch_folder_id: &str,
    branch: &str,
) -> Result<StoredTips, sqlx::Error> {
    let row: Option<(Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT enqueued_tip, indexed_tip FROM branch_tips
         WHERE watch_folder_id = ?1 AND branch = ?2",
    )
    .bind(watch_folder_id)
    .bind(branch)
    .fetch_optional(pool)
    .await?;
    Ok(row
        .map(|(enqueued, indexed)| StoredTips { enqueued, indexed })
        .unwrap_or_default())
}

/// Record that `tip`'s whole plan entered the queue.
pub(crate) async fn record_enqueued(
    pool: &SqlitePool,
    watch_folder_id: &str,
    branch: &str,
    tip: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO branch_tips (watch_folder_id, branch, enqueued_tip, updated_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT (watch_folder_id, branch)
         DO UPDATE SET enqueued_tip = excluded.enqueued_tip, updated_at = excluded.updated_at",
    )
    .bind(watch_folder_id)
    .bind(branch)
    .bind(tip)
    .bind(wqm_common::timestamps::now_utc())
    .execute(pool)
    .await?;
    Ok(())
}

/// The branches something is recorded for under `watch_folder_id`.
pub(crate) async fn recorded_branches(
    pool: &SqlitePool,
    watch_folder_id: &str,
) -> Result<HashSet<String>, sqlx::Error> {
    let rows: Vec<(String,)> =
        sqlx::query_as("SELECT branch FROM branch_tips WHERE watch_folder_id = ?1")
            .bind(watch_folder_id)
            .fetch_all(pool)
            .await?;
    Ok(rows.into_iter().map(|(b,)| b).collect())
}

/// Drop what is recorded for `branch`: the follower no longer holds it.
pub(crate) async fn forget(
    pool: &SqlitePool,
    watch_folder_id: &str,
    branch: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query("DELETE FROM branch_tips WHERE watch_folder_id = ?1 AND branch = ?2")
        .bind(watch_folder_id)
        .bind(branch)
        .execute(pool)
        .await?;
    Ok(())
}

/// Promote the enqueued tip to indexed when the queue holds nothing pending or
/// in progress for `(tenant_id, branch)`. Returns whether it moved. A failed
/// item does not block: it is never retried on its own, and the paths it
/// covers then read as changed (absent on an inheriting branch, never wrong).
pub(crate) async fn promote_if_drained(
    pool: &SqlitePool,
    watch_folder_id: &str,
    tenant_id: &str,
    branch: &str,
) -> Result<bool, sqlx::Error> {
    let done = sqlx::query(
        "UPDATE branch_tips SET indexed_tip = enqueued_tip, updated_at = ?5
         WHERE watch_folder_id = ?1 AND branch = ?2
           AND enqueued_tip IS NOT NULL
           AND (indexed_tip IS NULL OR indexed_tip <> enqueued_tip)
           AND NOT EXISTS (
               SELECT 1 FROM unified_queue
               WHERE tenant_id = ?3 AND branch = ?4
                 AND status IN ('pending', 'in_progress'))",
    )
    .bind(watch_folder_id)
    .bind(branch)
    .bind(tenant_id)
    .bind(branch)
    .bind(wqm_common::timestamps::now_utc())
    .execute(pool)
    .await?;
    Ok(done.rows_affected() > 0)
}

/// The indexed tip of `branch` in the project `tenant_id`, when recorded.
pub async fn indexed_tip_for_tenant(
    pool: &SqlitePool,
    tenant_id: &str,
    branch: &str,
) -> Option<String> {
    sqlx::query_scalar::<_, String>(
        "SELECT bt.indexed_tip FROM branch_tips bt
           JOIN watch_folders w ON w.watch_id = bt.watch_folder_id
         WHERE w.tenant_id = ?1 AND bt.branch = ?2 AND bt.indexed_tip IS NOT NULL
         LIMIT 1",
    )
    .bind(tenant_id)
    .bind(branch)
    .fetch_optional(pool)
    .await
    .ok()
    .flatten()
}

/// The paths that differ between the trunk and `head`, the trunk taken at
/// `indexed_tip` when one is recorded and still in the repository, else at
/// the tip its ref names (`git::paths_changed_between`). `None` when git
/// cannot say.
pub fn trunk_changed_paths(
    repo_root: &Path,
    trunk: &str,
    head: &str,
    indexed_tip: Option<&str>,
) -> Option<Arc<HashSet<String>>> {
    indexed_tip
        .and_then(|tip| crate::git::paths_changed_from_commit(repo_root, tip, head))
        .or_else(|| crate::git::paths_changed_between(repo_root, trunk, head))
}
