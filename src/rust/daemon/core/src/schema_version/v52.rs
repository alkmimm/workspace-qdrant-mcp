//! Migration v52: the branch tip follower records the tips it holds.
//!
//! `enqueued_tip` survives a restart (the follower kept it in memory only, so
//! the first pass after a restart lost the move's diff), and `indexed_tip` is
//! the trunk tip every fill-in diff compares against (see
//! `branch_switch::indexed_tip`).

use async_trait::async_trait;
use sqlx::SqlitePool;

use super::{migration::Migration, SchemaError};
use crate::branch_switch::indexed_tip::CREATE_BRANCH_TIPS_SQL;

pub struct V52Migration;

#[async_trait]
impl Migration for V52Migration {
    async fn up(&self, pool: &SqlitePool) -> Result<(), SchemaError> {
        sqlx::query(CREATE_BRANCH_TIPS_SQL).execute(pool).await?;
        Ok(())
    }

    fn version(&self) -> i32 {
        52
    }

    fn description(&self) -> &'static str {
        "Record the tip each followed branch is enqueued and indexed at"
    }
}
