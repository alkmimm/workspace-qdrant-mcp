//! Edits of one content row's `branches` set (Layer 2 stage 2).
//!
//! Split from `operations.rs` (2026-12-14) when a tag learned to move in one
//! statement: the trunk leaving a generation hands it to the branches that
//! inherit it (`strategies::processing::file::inherit`).

use sqlx::SqlitePool;
use wqm_common::timestamps;

use super::operations::parse_branches;

/// Remove `branches` from a content-row's `branches` set.
///
/// If the set becomes empty the content is no longer held by any branch in this
/// watch folder, so the row is deleted (CASCADE drops its `qdrant_chunks`);
/// otherwise the set is updated in place. Returns the number of branches
/// REMAINING (0 ⇒ the row was deleted).
pub async fn remove_branches_from_tracked_file(
    pool: &SqlitePool,
    file_id: i64,
    branches: &[String],
) -> Result<usize, sqlx::Error> {
    edit_tracked_file_branches(pool, file_id, branches, &[]).await
}

/// Take `remove` off and put `add` on a content-row's `branches` set, in one
/// write transaction (`BEGIN IMMEDIATE`: a tag another writer adds between
/// the read and the write is never lost). The row is deleted when the set
/// empties (CASCADE drops its `qdrant_chunks`). Returns the number of branches
/// REMAINING (0 ⇒ deleted).
pub async fn edit_tracked_file_branches(
    pool: &SqlitePool,
    file_id: i64,
    remove: &[String],
    add: &[String],
) -> Result<usize, sqlx::Error> {
    let mut tx = crate::db_retry::begin_immediate(pool).await?;
    let current: Option<String> =
        sqlx::query_scalar("SELECT branches FROM tracked_files WHERE file_id = ?1")
            .bind(file_id)
            .fetch_optional(&mut *tx)
            .await?;
    let mut set = parse_branches(current);
    set.retain(|b| !remove.contains(b));
    for b in add {
        if !set.contains(b) {
            set.push(b.clone());
        }
    }

    if set.is_empty() {
        sqlx::query("DELETE FROM tracked_files WHERE file_id = ?1")
            .bind(file_id)
            .execute(&mut *tx)
            .await?;
    } else {
        let json = serde_json::to_string(&set).unwrap_or_else(|_| "[]".to_string());
        let now = timestamps::now_utc();
        sqlx::query("UPDATE tracked_files SET branches = ?1, updated_at = ?2 WHERE file_id = ?3")
            .bind(&json)
            .bind(&now)
            .bind(file_id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(set.len())
}
