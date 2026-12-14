//! Removal of branch tags from ONE tracked content row: the reference-counted
//! Qdrant write (point delete or `branch` array shrink), the `tracked_files`
//! update, and the FTS5 / graph / keyword cleanups that follow.
//!
//! Extracted from `delete.rs` when it learned to drop several branches at once
//! (row-level branch prune, see `prune_set`): Qdrant 1.20 applies every
//! `set_payload` on a point of a non-appendable segment by copying the point,
//! vectors included, so N tags dropped one write at a time cost N copies.

use std::path::Path;
use std::time::Instant;

use sqlx::SqlitePool;
use tracing::{debug, info, warn};

use super::delete::{
    covered_delete_policy, delete_target_still_exists, ignored_under_current_rules,
    is_branch_prune_delete, is_covered_by_live_generation, preserve_pruned_entry,
    CoveredDeletePolicy,
};
use crate::context::ProcessingContext;
use crate::fts_batch_processor::{FtsBatchConfig, FtsBatchProcessor};
use crate::processing_timings::PhaseTiming;
use crate::tracked_files_schema;
use crate::unified_queue_processor::{UnifiedProcessorError, UnifiedProcessorResult};
use crate::unified_queue_schema::UnifiedQueueItem;

/// Delete a file that is present in tracked_files: Qdrant (ref-counted), SQLite,
/// FTS5, graph edges, and keyword extractions.
///
/// **F-035:** if the Qdrant delete fails, `tracked_files` row is preserved and
/// `Err` is returned so the queue row gets retry metadata. Without this guard,
/// stale vectors stayed in Qdrant while local tracking was already wiped.
///
/// `remove` are the branches to drop from this row — `[item.branch]` for every
/// delete but a row-level branch prune, which strips all the dead branches of
/// the row in ONE Qdrant write (see `prune_set`). Every guard below is
/// evaluated against the whole set.
#[allow(clippy::too_many_arguments)]
pub(super) async fn delete_tracked_file_tags(
    ctx: &ProcessingContext,
    item: &UnifiedQueueItem,
    pool: &SqlitePool,
    watch_folder_id: &str,
    relative_path: &str,
    abs_file_path: &str,
    existing: &tracked_files_schema::TrackedFile,
    remove: &[String],
    timings: &mut Vec<PhaseTiming>,
    delete_start: Instant,
) -> UnifiedProcessorResult<()> {
    let bp = existing.base_point.as_deref();
    let tags = remove.join(",");

    // Post-delete predicates (computed before mutating; the queries exclude THIS
    // row). Layer 2 stage 2: one row per content with a `branches` set; the
    // physical point is shared across branches AND clones.
    //   - r_new_empty: dropping `remove` empties THIS row's set (row vanishes).
    //   - other_refs_bp: another row (clone) still references base_point.
    //   - strip_from_point: the branches of `remove` no other row holds for
    //     base_point — only those leave the shared point's array.
    let r_new_empty = would_remove_all_tags(&existing.branches, remove);

    // Branch-prune safety net (paired with the marker bypass in
    // `process_file_delete`): when dropping `item.branch` would empty this file's
    // branch set — removing its last index entry, not just one tag — but the file
    // is still present on disk, it is a present-but-mislabeled file, NOT a deleted
    // one. Preserve the entry: a stale-branch label is benign, deleting the index
    // of a working-tree file is not (the corpus-wipe this module's guards exist to
    // prevent). Reconciliation re-tags it under the live branch on a later pass.
    // Watcher/folder deletes never trip this — they reach `delete_tracked_file`
    // only once the file is gone from disk, so the on-disk check is false. The
    // `is_branch_prune_delete` gate scopes the preserve to branch pruning ONLY:
    // an ignore-rule exclusion (`is_ignore_excluded_delete`) wants the now-ignored
    // file gone from the index entirely, so it must fall through and delete even
    // its last tag.
    // Stage 3 (#224) refines this guard with the fact it always lacked: is the
    // on-disk file served by ANOTHER generation on a live branch? The Layer-2
    // model keeps one row per distinct cross-branch content, so a path routinely
    // has several generations and only the live-tagged one answers reads. When
    // `covered_by_live_generation` is stamped, this row is stale debris — the
    // file stays indexed via the covering generation, so preserving it just
    // keeps dead weight AND re-enqueues the same no-op delete every startup
    // (measured 2026-07-15: 1,034 preserves per boot). Without the flag the
    // original protection stands unchanged.
    let covered = is_covered_by_live_generation(item);
    // The preserve promises "reconciliation re-tags it on a later pass" — which
    // is false when the on-disk file is IGNORED under the current rules: every
    // enqueue path skips it, so the stale generation would sit in the index
    // forever with whatever it held on the dead branch. Observed 2026-09-20:
    // DOC-V2's git-ignored `scripts/ext-stack/credentials.json`, indexed once
    // on `codex/mobile-contextual-filters` before the ignore rule existed,
    // survived every prune with a 32-char password in FTS5. Same gate as the
    // dequeue check for Adds, so the two paths cannot disagree.
    let ignored_now = ignored_under_current_rules(abs_file_path, relative_path);
    if preserve_pruned_entry(
        r_new_empty,
        delete_target_still_exists(Path::new(abs_file_path)),
        is_branch_prune_delete(item),
        ignored_now,
        covered,
        covered_delete_policy(),
    ) {
        if covered && covered_delete_policy() == CoveredDeletePolicy::Dry {
            debug!(
                "[stage3-dry] WOULD delete stale generation of '{}' (file_id={}, pruned \
                 branch '{}' is its only tag; another live generation serves the file) — \
                 set WQM_BRANCH_PRUNE_COVERED_DELETE=on to enable",
                relative_path, existing.file_id, tags
            );
        } else {
            info!(
                "Preserving index for '{}': pruned branch '{}' is its only tag but the \
                 file is still on disk (mislabeled, not deleted) — leaving entry for \
                 reconciliation to re-tag",
                relative_path, tags
            );
        }
        return Ok(());
    }
    if r_new_empty && ignored_now && is_branch_prune_delete(item) {
        info!(
            "Deleting stale generation of '{}': pruned branch '{}' was its only tag and the \
             on-disk file is ignored under the current rules — no reconciliation would ever \
             re-tag it",
            relative_path, tags
        );
    }

    let (other_refs_bp, strip_from_point) = match bp {
        Some(bp) => {
            let other_refs = ctx
                .queue_manager
                .has_other_references(bp, existing.file_id)
                .await
                .map_err(|e| {
                    UnifiedProcessorError::Storage(format!(
                        "Failed to check shared point references: {e}"
                    ))
                })?;
            let mut strip = Vec::with_capacity(remove.len());
            for branch in remove {
                let held = ctx
                    .queue_manager
                    .branch_held_by_other(bp, existing.file_id, branch)
                    .await
                    .map_err(|e| {
                        UnifiedProcessorError::Storage(format!(
                            "Failed to check shared branch references: {e}"
                        ))
                    })?;
                if !held {
                    strip.push(branch.clone());
                }
            }
            (other_refs, strip)
        }
        None => (false, Vec::new()),
    };
    // Delete the physical points only when this row vanishes AND no other row
    // references the base_point.
    let delete_points = r_new_empty && !other_refs_bp;

    let t0 = Instant::now();
    if let Some(bp) = bp {
        if delete_points {
            if let Err(e) = delete_qdrant_points(ctx, item, pool, relative_path, existing).await {
                timings.push(PhaseTiming {
                    phase: "qdrant_delete",
                    duration_ms: t0.elapsed().as_millis() as u64,
                });
                warn!(
                    "Qdrant delete failed for {} — leaving tracked_files row intact and queuing retry: {}",
                    relative_path, e
                );
                return Err(e);
            }
        } else if !strip_from_point.is_empty() {
            // Content stays (another row/clone references it), but these branches
            // are no longer held by any row — drop them from the shared point's
            // array, in one write: each Qdrant write copies the points.
            if let Err(e) = ctx
                .storage_client
                .remove_branches_from_base_point(&item.collection, bp, &strip_from_point)
                .await
            {
                warn!(
                    "Failed to drop branch(es) {} from base_point {} on delete of {}: {}",
                    strip_from_point.join(","),
                    bp,
                    relative_path,
                    e
                );
                if is_branch_prune_delete(item) {
                    return Err(UnifiedProcessorError::Storage(e.to_string()));
                }
            }
        }
    }
    timings.push(PhaseTiming {
        phase: "qdrant_delete",
        duration_ms: t0.elapsed().as_millis() as u64,
    });

    // SQLite: remove the branches from the content-row's set (deletes the row
    // when its set empties; CASCADE drops qdrant_chunks).
    let t0 = Instant::now();
    let remaining =
        tracked_files_schema::remove_branches_from_tracked_file(pool, existing.file_id, remove)
            .await;
    timings.push(PhaseTiming {
        phase: "sqlite_cleanup",
        duration_ms: t0.elapsed().as_millis() as u64,
    });
    let row_deleted = matches!(remaining, Ok(0));
    if let Err(e) = &remaining {
        warn!(
            "SQLite branch-remove failed for {}: {}. Marked for reconciliation.",
            relative_path, e
        );
        let _ = tracked_files_schema::mark_needs_reconcile(
            pool,
            existing.file_id,
            &format!("branch_remove_failed: {}", e),
        )
        .await;
        return Ok(());
    }

    if row_deleted {
        // Content fully gone for this ROW — purge FTS5 (keyed by file_id, so it
        // only touches this generation's code_lines).
        let t0 = Instant::now();
        cleanup_fts5(ctx, existing).await;
        timings.push(PhaseTiming {
            phase: "fts5_cleanup",
            duration_ms: t0.elapsed().as_millis() as u64,
        });
        // The graph is keyed by content generation (this row's base_point): the
        // generation's rows go exactly when no tracked row references it any
        // more. Another version of the path is another branch's graph and is
        // untouched; a clone row still holding the base_point keeps it.
        if let (Some(bp), false) = (bp, other_refs_bp) {
            super::graph_ingest::delete_graph_generation(ctx, &item.tenant_id, relative_path, bp)
                .await;
        }
        // Keyword extractions are still keyed by (tenant, PATH), not by
        // file_id — they describe the file, not one content generation. When
        // another generation still tracks this path (stage 3 covered delete, or
        // an overlap-debris strip, #224), purging them here would wipe the
        // keywords of a file that remains fully indexed. Only the last
        // generation of a path may clear them. Checked two ways: the
        // producer-stamped `covered` flag (prune deletes) AND an in-situ
        // survivor query — the latter needs no producer cooperation, so it also
        // protects watcher/update/overlap-sweep deletes. On a query error, skip
        // the cleanup (conservative).
        let survivor = match tracked_files_schema::other_generation_exists(
            pool,
            watch_folder_id,
            relative_path,
            existing.file_id,
        )
        .await
        {
            Ok(exists) => exists,
            Err(e) => {
                warn!(
                    "[overlap] survivor check failed for '{}' (file_id={}): {} — keeping \
                     the path-keyed keyword extraction (conservative)",
                    relative_path, existing.file_id, e
                );
                true
            }
        };
        if covered || survivor {
            debug!(
                "'{}' — keeping keyword extraction: path still tracked by \
                 another generation (covered={}, survivor={})",
                relative_path, covered, survivor
            );
        } else {
            let doc_id = crate::generate_document_id(&item.tenant_id, abs_file_path);
            super::keyword_persist::delete_extraction(pool, &doc_id).await;
        }
    } else {
        // Branches removed but content remains — drop them from FTS5 metadata so
        // `grep` on them no longer matches, keeping code_lines for the other
        // branches.
        for branch in remove {
            remove_branch_from_fts5(ctx, existing.file_id, branch).await;
        }
    }

    info!(
        "Removed branch {} for: {} in {}ms (row_deleted={}, delete_points={})",
        tags,
        relative_path,
        delete_start.elapsed().as_millis(),
        row_deleted,
        delete_points
    );
    Ok(())
}

/// Delete Qdrant points for a tracked file.
///
/// **F-035:** propagate Qdrant errors so the caller can short-circuit SQLite
/// cleanup. Returning `Ok(())` on failure silently dropped the local row
/// while leaving the vectors retrievable in Qdrant.
async fn delete_qdrant_points(
    ctx: &ProcessingContext,
    item: &UnifiedQueueItem,
    pool: &SqlitePool,
    relative_path: &str,
    existing: &tracked_files_schema::TrackedFile,
) -> UnifiedProcessorResult<()> {
    let point_ids = tracked_files_schema::get_chunk_point_ids(pool, existing.file_id)
        .await
        .map_err(|e| {
            UnifiedProcessorError::Storage(format!("Failed to read tracked point IDs: {e}"))
        })?;

    if point_ids.is_empty() {
        return Ok(());
    }

    // Layer 2: delete by the EXACT shared point IDs for this content-row, NOT by
    // a `file_path` filter. Two branches can hold the same path with different
    // content (different base_point ⇒ different points, identical file_path
    // payload); a path filter would wipe the other branch's vectors. This branch
    // only runs when `has_other_references == false`, so the base_point is truly
    // orphaned and deleting exactly these IDs is correct. F-035: Qdrant errors
    // propagate so the queue row retries (delete_points_by_ids errors on fault).
    ctx.storage_client
        .delete_points_by_ids(&item.collection, &point_ids)
        .await
        .map_err(|e| {
            UnifiedProcessorError::Storage(format!(
                "Qdrant delete failed for {} ({} tracked points): {}",
                relative_path,
                point_ids.len(),
                e
            ))
        })?;
    Ok(())
}

/// Clean up FTS5 code_lines for a fully-removed file (non-fatal).
async fn cleanup_fts5(ctx: &ProcessingContext, existing: &tracked_files_schema::TrackedFile) {
    if let Some(sdb) = &ctx.search_db {
        let processor = FtsBatchProcessor::new(sdb, FtsBatchConfig::default());
        if let Err(e) = processor.delete_file(existing.file_id).await {
            warn!(
                "FTS5: failed to delete code_lines for file_id={}: {} (non-fatal)",
                existing.file_id, e
            );
        } else {
            debug!("FTS5: deleted code_lines for file_id={}", existing.file_id);
        }
    }
}

/// Drop a single branch from a file's FTS5 `file_metadata` row WITHOUT deleting
/// its `code_lines` (Layer 2 stage 2 — other branches still hold the content).
async fn remove_branch_from_fts5(ctx: &ProcessingContext, file_id: i64, branch: &str) {
    if let Some(sdb) = &ctx.search_db {
        if let Err(e) = sdb.remove_branch_from_file_metadata(file_id, branch).await {
            warn!(
                "FTS5: failed to drop branch {} from file_id={}: {} (non-fatal)",
                branch, file_id, e
            );
        }
    }
}

/// True when dropping `remove` would empty this file's branch set — every tag
/// it holds is being removed, so the whole index entry (Qdrant points + tracked
/// row) goes, not just some branch labels. A row keeping any other tag returns
/// false: the shared points survive with the remaining tags.
fn would_remove_all_tags(branches: &[String], remove: &[String]) -> bool {
    branches.iter().all(|b| remove.contains(b))
}

#[cfg(test)]
mod tests {
    use super::would_remove_all_tags;

    #[test]
    fn would_remove_all_tags_only_when_every_tag_goes() {
        let v = |xs: &[&str]| xs.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        // Sole tag → removing it empties the set (the index entry would vanish).
        assert!(would_remove_all_tags(
            &v(&["fix/feature"]),
            &v(&["fix/feature"])
        ));
        // Multi-branch → dropping one tag leaves the others (point survives).
        assert!(!would_remove_all_tags(
            &v(&["fix/feature", "main"]),
            &v(&["fix/feature"])
        ));
        assert!(!would_remove_all_tags(
            &v(&["main", "dev"]),
            &v(&["fix/feature"])
        ));
        // Row-level prune: every dead tag of a dead-only row empties it…
        assert!(would_remove_all_tags(
            &v(&["dead-a", "dead-b", "dead-a"]),
            &v(&["dead-a", "dead-b"])
        ));
        // …while a live tag keeps it.
        assert!(!would_remove_all_tags(
            &v(&["dead-a", "live", "dead-b"]),
            &v(&["dead-a", "dead-b"])
        ));
    }
}
