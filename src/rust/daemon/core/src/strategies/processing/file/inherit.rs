//! Branches that take over the trunk's generation of a path as the trunk
//! leaves it — inherit before move.
//!
//! A worktree branch holds no tag on a file it shares with the trunk: its
//! reads fill the file in from the trunk's generation
//! (`branch_switch::worktree_inherit`). When the trunk's tag leaves that
//! generation (the trunk changed or deleted the file), the branch would lose
//! the file from its view, or see the trunk's NEW content as its own once the
//! diff catches up. The branch tip follower names those branches on the
//! trunk's item (`{"inherit":{"hash":…,"branches":[…]}}`, see
//! `branch_switch::tip_heirs`) and the processor adds them in the SAME writes
//! that take the trunk's tag off: the Qdrant points are copied once, as
//! before, and the generation is never deleted under its heirs.
//!
//! Every heir is checked again here, against the state the write sees: the
//! generation must still be the one the follower read (`hash`), and the heir
//! must still hold no generation of the path (its own content wins in every
//! read, and the index never gives a branch two generations of one path).

use sqlx::SqlitePool;
use tracing::debug;

use crate::tracked_files_schema::TrackedFile;
use crate::unified_queue_processor::{UnifiedProcessorError, UnifiedProcessorResult};
use crate::unified_queue_schema::UnifiedQueueItem;

/// The metadata field the follower stamps on a trunk item with heirs.
pub(crate) const INHERIT_FIELD: &str = "inherit";

/// What a trunk item asks to hand over: the generation's content hash, and
/// the branches that inherit it.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Inheritance {
    pub(crate) hash: String,
    pub(crate) branches: Vec<String>,
}

/// The item's inheritance, when it carries one with at least one heir.
pub(crate) fn inheritance_of(item: &UnifiedQueueItem) -> Option<Inheritance> {
    let meta: serde_json::Value = serde_json::from_str(item.metadata.as_deref()?).ok()?;
    let inherit = meta.get(INHERIT_FIELD)?;
    let hash = inherit.get("hash")?.as_str()?.to_string();
    let branches: Vec<String> = inherit
        .get("branches")?
        .as_array()?
        .iter()
        .filter_map(|b| b.as_str().map(str::to_string))
        .collect();
    (!branches.is_empty()).then_some(Inheritance { hash, branches })
}

/// The heirs `existing` is handed to as `remove` leaves it: those named on
/// the item that still hold no generation of `relative_path`, when
/// `existing` is still the generation the follower read. A failed check
/// fails the item (the queue retries it): a heir dropped would lose the file
/// from its view, one added unchecked could end up with two generations.
pub(super) async fn heirs_to_add(
    pool: &SqlitePool,
    item: &UnifiedQueueItem,
    watch_folder_id: &str,
    relative_path: &str,
    existing: &TrackedFile,
    remove: &[String],
) -> UnifiedProcessorResult<Vec<String>> {
    let Some(inheritance) = inheritance_of(item) else {
        return Ok(Vec::new());
    };
    if inheritance.hash != existing.file_hash {
        debug!(
            "inherit: '{}' moved off {} since the follower planned (now {}); no heir",
            relative_path, inheritance.hash, existing.file_hash
        );
        return Ok(Vec::new());
    }
    let mut heirs: Vec<String> = Vec::new();
    for branch in inheritance.branches {
        if remove.contains(&branch)
            || existing.branches.contains(&branch)
            || heirs.contains(&branch)
        {
            continue;
        }
        let holds = holds_any_generation(pool, watch_folder_id, relative_path, &branch)
            .await
            .map_err(|e| {
                UnifiedProcessorError::Storage(format!(
                    "inherit: could not check '{branch}' on '{relative_path}': {e}"
                ))
            })?;
        if !holds {
            heirs.push(branch);
        }
    }
    Ok(heirs)
}

/// Whether `branch` holds any generation of `relative_path` in the folder.
async fn holds_any_generation(
    pool: &SqlitePool,
    watch_folder_id: &str,
    relative_path: &str,
    branch: &str,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM tracked_files
                         WHERE watch_folder_id = ?1 AND relative_path = ?2
                           AND EXISTS (SELECT 1 FROM json_each(branches) WHERE value = ?3))",
    )
    .bind(watch_folder_id)
    .bind(relative_path)
    .bind(branch)
    .fetch_one(pool)
    .await
}

#[cfg(test)]
#[path = "inherit_tests.rs"]
mod tests;
