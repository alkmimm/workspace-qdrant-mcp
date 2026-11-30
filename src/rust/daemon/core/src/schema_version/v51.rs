//! Migration v51: seek directly to the recent activity window used by ETA.

use async_trait::async_trait;
use sqlx::SqlitePool;

use super::{migration::Migration, SchemaError};
use crate::indexing_progress::TRACKED_UPDATE_EPOCH_SQL;

pub struct V51Migration;

#[async_trait]
impl Migration for V51Migration {
    async fn up(&self, pool: &SqlitePool) -> Result<(), SchemaError> {
        let tracked_files_exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master
             WHERE type = 'table' AND name = 'tracked_files')",
        )
        .fetch_one(pool)
        .await?;
        if tracked_files_exists {
            sqlx::query(&format!(
                "CREATE INDEX IF NOT EXISTS idx_tracked_files_indexing_epoch
                 ON tracked_files (({TRACKED_UPDATE_EPOCH_SQL}), watch_folder_id)"
            ))
            .execute(pool)
            .await?;
        }
        Ok(())
    }

    fn version(&self) -> i32 {
        51
    }

    fn description(&self) -> &'static str {
        "Index the recent tracked file activity used for indexing ETA"
    }
}
