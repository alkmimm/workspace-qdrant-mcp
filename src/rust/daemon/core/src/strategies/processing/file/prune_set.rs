//! Row-level branch-prune deletes: one queue item strips every dead branch of
//! one tracked row (see `startup::reconciliation::branch_prune_enqueue`).
//!
//! The item's `branch` column is the first dead branch; the payload lists all of
//! them under `pruned_branches`. When that set has exactly one holder row at the
//! path, the row's points are written ONCE (shrunk or deleted). Anything else —
//! a branch already gone from the row, several generations holding a branch —
//! is done branch by branch through the ordinary single-branch delete, with its
//! exact semantics (newest holder, shadowed-holder sweep, path fallback).

use std::time::Instant;

use sqlx::SqlitePool;

use super::delete::{delete_for_branch, is_branch_prune_delete};
use crate::context::ProcessingContext;
use crate::processing_timings::PhaseTiming;
use crate::startup::reconciliation::branch_prune_enqueue::PRUNED_BRANCHES_FIELD;
use crate::tracked_files_schema::{self, TrackedFile};
use crate::unified_queue_processor::{UnifiedProcessorError, UnifiedProcessorResult};
use crate::unified_queue_schema::UnifiedQueueItem;

/// The branches this delete removes, sorted: the payload's `pruned_branches`
/// for a row-level branch prune, otherwise `[item.branch]`.
///
/// A list that is malformed, empty, or does not contain the item's own branch
/// is ignored — the item then removes only its branch column, as before.
pub(super) fn prune_set(item: &UnifiedQueueItem) -> Vec<String> {
    let single = || vec![item.branch.clone()];
    if !is_branch_prune_delete(item) {
        return single();
    }
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&item.payload_json) else {
        return single();
    };
    let Some(list) = value
        .get(PRUNED_BRANCHES_FIELD)
        .and_then(serde_json::Value::as_array)
    else {
        return single();
    };
    let mut set = Vec::with_capacity(list.len());
    for entry in list {
        match entry.as_str() {
            Some(branch) if !branch.is_empty() => set.push(branch.to_string()),
            _ => return single(),
        }
    }
    set.sort_unstable();
    set.dedup();
    if !set.contains(&item.branch) {
        return single();
    }
    set
}

/// The one row holding EVERY branch of `remove` at the path, when no other row
/// holds any of them; `None` otherwise.
pub(super) async fn exclusive_holder(
    pool: &SqlitePool,
    watch_folder_id: &str,
    relative_path: &str,
    remove: &[String],
) -> UnifiedProcessorResult<Option<TrackedFile>> {
    let mut holder: Option<TrackedFile> = None;
    for branch in remove {
        let mut rows = tracked_files_schema::lookup_tracked_files_holding_branch(
            pool,
            watch_folder_id,
            relative_path,
            branch,
        )
        .await
        .map_err(|e| {
            UnifiedProcessorError::Storage(format!(
                "Failed to look up tracked file {relative_path}: {e}"
            ))
        })?;
        if rows.len() != 1 {
            return Ok(None);
        }
        let row = rows.pop().expect("one row");
        match &holder {
            Some(h) if h.file_id != row.file_id => return Ok(None),
            Some(_) => {}
            None => holder = Some(row),
        }
    }
    Ok(holder)
}

/// Strip all of `remove` from the row holding them: one Qdrant write when a
/// single row holds them all, else the single-branch delete per branch.
#[allow(clippy::too_many_arguments)]
pub(super) async fn delete_coalesced(
    ctx: &ProcessingContext,
    item: &UnifiedQueueItem,
    pool: &SqlitePool,
    watch_folder_id: &str,
    relative_path: &str,
    abs_file_path: &str,
    remove: &[String],
    timings: &mut Vec<PhaseTiming>,
    delete_start: Instant,
) -> UnifiedProcessorResult<()> {
    if let Some(row) = exclusive_holder(pool, watch_folder_id, relative_path, remove).await? {
        timings.push(PhaseTiming {
            phase: "lookup",
            duration_ms: delete_start.elapsed().as_millis() as u64,
        });
        return super::delete_row::delete_tracked_file_tags(
            ctx,
            item,
            pool,
            watch_folder_id,
            relative_path,
            abs_file_path,
            &row,
            remove,
            timings,
            delete_start,
        )
        .await;
    }
    // Repeating an already-applied single-branch delete is a no-op, so a retry
    // after a partial failure converges.
    for branch in remove {
        let mut single = item.clone();
        single.branch = branch.clone();
        delete_for_branch(
            ctx,
            &single,
            pool,
            watch_folder_id,
            relative_path,
            abs_file_path,
            timings,
            delete_start,
        )
        .await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::startup::reconciliation::branch_prune::{
        BRANCH_PRUNE_COVERED_DELETE_METADATA, BRANCH_PRUNE_DELETE_METADATA,
    };
    use crate::unified_queue_schema::{ItemType, QueueOperation, QueueStatus};

    fn item(branch: &str, payload: &str, metadata: Option<&str>) -> UnifiedQueueItem {
        UnifiedQueueItem {
            queue_id: "q1".into(),
            idempotency_key: "k1".into(),
            item_type: ItemType::File,
            op: QueueOperation::Delete,
            tenant_id: "t1".into(),
            collection: "projects".into(),
            status: QueueStatus::Pending,
            branch: branch.into(),
            payload_json: payload.into(),
            metadata: metadata.map(str::to_string),
            created_at: String::new(),
            updated_at: String::new(),
            lease_until: None,
            worker_id: None,
            retry_count: 0,
            error_message: None,
            last_error_at: None,
            file_path: None,
            qdrant_status: None,
            search_status: None,
            decision_json: None,
        }
    }

    const PAYLOAD: &str = r#"{"file_path":"src/a.rs","pruned_branch":"dead-a","pruned_branches":["dead-c","dead-a","dead-b","dead-a"]}"#;

    #[test]
    fn prune_set_reads_the_row_level_list_only_from_prune_deletes() {
        let row = item(
            "dead-a",
            PAYLOAD,
            Some(BRANCH_PRUNE_COVERED_DELETE_METADATA),
        );
        assert_eq!(prune_set(&row), vec!["dead-a", "dead-b", "dead-c"]);
        let plain = item("dead-a", PAYLOAD, Some(BRANCH_PRUNE_DELETE_METADATA));
        assert_eq!(prune_set(&plain).len(), 3);
        // A watcher delete never strips more than its own branch.
        assert_eq!(prune_set(&item("dead-a", PAYLOAD, None)), vec!["dead-a"]);
    }

    #[test]
    fn prune_set_falls_back_to_the_branch_column_on_any_odd_shape() {
        let meta = Some(BRANCH_PRUNE_DELETE_METADATA);
        for payload in [
            r#"{"file_path":"src/a.rs","pruned_branch":"dead-a"}"#,
            r#"{"file_path":"src/a.rs","pruned_branches":[]}"#,
            r#"{"file_path":"src/a.rs","pruned_branches":"dead-a"}"#,
            r#"{"file_path":"src/a.rs","pruned_branches":["dead-a",""]}"#,
            r#"{"file_path":"src/a.rs","pruned_branches":["dead-a",7]}"#,
            // The list must contain the item's own branch.
            r#"{"file_path":"src/a.rs","pruned_branches":["dead-x","dead-y"]}"#,
            "not json",
        ] {
            assert_eq!(
                prune_set(&item("dead-a", payload, meta)),
                vec!["dead-a"],
                "{payload}"
            );
        }
    }
}
