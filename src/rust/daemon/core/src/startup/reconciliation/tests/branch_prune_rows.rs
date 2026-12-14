//! Row-level branch pruning: one `file|delete` per tracked row, carrying every
//! dead branch it holds, so the delete side strips them in one Qdrant write
//! (each `set_payload` copies the point inside Qdrant — see
//! `branch_prune_enqueue`).

use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;

use tempfile::TempDir;

use crate::queue_operations::QueueManager;

use super::super::branch_prune::prune_orphaned_branches;
use super::super::branch_prune_enqueue::{enqueue_row_deletes, CoveredBudget};
use super::branch_prune::{init_repo, insert_watch_folder};
use super::{create_test_pool, setup_schema};

/// One content row holding `branches`, with a distinct hash per row.
async fn insert_row(pool: &sqlx::SqlitePool, branches: &[&str], relative_path: &str, hash: &str) {
    sqlx::query(
        "INSERT INTO tracked_files \
         (watch_folder_id, branches, file_mtime, file_hash, relative_path, collection, created_at, updated_at) \
         VALUES ('w1', ?1, '2025-01-01T00:00:00Z', ?2, ?3, 'projects', \
         '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z')",
    )
    .bind(serde_json::to_string(branches).unwrap())
    .bind(hash)
    .bind(relative_path)
    .execute(pool)
    .await
    .unwrap();
}

/// `(branch column, payload)` of every queued prune delete, in path order.
async fn queued_deletes(pool: &sqlx::SqlitePool) -> Vec<(String, String, serde_json::Value)> {
    let rows: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT file_path, branch, payload_json FROM unified_queue \
         WHERE item_type = 'file' AND op = 'delete' ORDER BY file_path",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    rows.into_iter()
        .map(|(path, branch, payload)| (path, branch, serde_json::from_str(&payload).unwrap()))
        .collect()
}

/// The 2026-12-14 shape: rows tagged by several dead worktree branches. Each
/// row yields ONE delete listing all its dead tags; the per-branch prune
/// enqueued (and later copied the points) once per tag.
#[tokio::test]
async fn coalesces_every_dead_tag_of_a_row_into_one_delete() {
    let pool = create_test_pool().await;
    setup_schema(&pool).await;
    let qm = Arc::new(QueueManager::new(pool.clone()));

    let repo_dir = TempDir::new().unwrap();
    init_repo(repo_dir.path(), &["live"]);
    insert_watch_folder(&pool, "w1", "t1", repo_dir.path().to_str().unwrap()).await;
    // The corpus, on a live branch (and the largest, so the primary guard holds).
    for f in ["a", "b", "c", "e"] {
        insert_row(
            &pool,
            &["live"],
            &format!("src/{f}.rs"),
            &format!("live-{f}"),
        )
        .await;
    }
    // A stale generation of a.rs held only by dead branches: covered by the
    // live generation, so it may go — in one delete, not three.
    insert_row(&pool, &["dead-3", "dead-1", "dead-2"], "src/a.rs", "old-a").await;
    // A live row also tagged by two dead branches: one tag-only strip.
    insert_row(&pool, &["live", "dead-2", "dead-1"], "src/d.rs", "d").await;

    let stats = prune_orphaned_branches(&pool, &qm).await.expect("prune");

    assert_eq!(stats.files_enqueued, 2, "one delete per row");
    assert_eq!(stats.tags_enqueued, 5, "3 + 2 dead tags ride on them");
    assert_eq!(stats.files_covered, 1, "only the stale a.rs generation");
    assert_eq!(stats.branches_pruned, 3);

    let queued = queued_deletes(&pool).await;
    assert_eq!(queued.len(), 2, "{queued:?}");
    let (path, branch, payload) = &queued[0];
    assert_eq!(path, "src/a.rs");
    assert_eq!(branch, "dead-1", "branch column = first dead tag");
    assert_eq!(payload["pruned_branch"], "dead-1");
    assert_eq!(
        payload["pruned_branches"],
        serde_json::json!(["dead-1", "dead-2", "dead-3"])
    );
    let (path, branch, payload) = &queued[1];
    assert_eq!(path, "src/d.rs");
    assert_eq!(branch, "dead-1");
    assert_eq!(
        payload["pruned_branches"],
        serde_json::json!(["dead-1", "dead-2"]),
        "the live tag is never listed"
    );
}

/// A row with one dead tag keeps the historical per-branch encoding, so items
/// already queued by an older daemon and new ones are read the same way.
#[tokio::test]
async fn single_dead_tag_row_keeps_the_per_branch_encoding() {
    let pool = create_test_pool().await;
    setup_schema(&pool).await;
    let qm = Arc::new(QueueManager::new(pool.clone()));

    let repo_dir = TempDir::new().unwrap();
    init_repo(repo_dir.path(), &["live"]);
    insert_watch_folder(&pool, "w1", "t1", repo_dir.path().to_str().unwrap()).await;
    for f in ["a", "b", "c"] {
        insert_row(
            &pool,
            &["live"],
            &format!("src/{f}.rs"),
            &format!("live-{f}"),
        )
        .await;
    }
    insert_row(&pool, &["gone"], "src/a.rs", "old-a").await;

    prune_orphaned_branches(&pool, &qm).await.expect("prune");

    let queued = queued_deletes(&pool).await;
    assert_eq!(queued.len(), 1);
    let (_, branch, payload) = &queued[0];
    assert_eq!(branch, "gone");
    assert_eq!(payload["pruned_branch"], "gone");
    assert!(payload.get("pruned_branches").is_none(), "{payload}");
}

/// The covered cap counts rows (Qdrant writes), whatever their tag count, and
/// a capped run defers whole rows in path order.
#[tokio::test]
async fn covered_cap_counts_rows_not_tags() {
    let pool = create_test_pool().await;
    setup_schema(&pool).await;
    let qm = QueueManager::new(pool.clone());

    let repo_dir = TempDir::new().unwrap();
    init_repo(repo_dir.path(), &[]);
    insert_watch_folder(&pool, "w1", "t1", repo_dir.path().to_str().unwrap()).await;
    insert_row(&pool, &["dead-1", "dead-2", "dead-3"], "src/a.rs", "a").await;
    insert_row(&pool, &["dead-1", "dead-3"], "src/b.rs", "b").await;

    let prunable: BTreeSet<String> = ["dead-1", "dead-2", "dead-3"].map(str::to_string).into();
    // Another (live) generation serves both paths: both rows are covered.
    let live: HashMap<String, Vec<i64>> = HashMap::from([
        ("src/a.rs".to_string(), vec![9_999]),
        ("src/b.rs".to_string(), vec![9_999]),
    ]);
    let mut budget = CoveredBudget::with_cap(1);
    let out = enqueue_row_deletes(&pool, &qm, "w1", "t1", &prunable, &live, &mut budget)
        .await
        .expect("enqueue");

    assert_eq!(out.total, 1, "the cap admits one row...");
    assert_eq!(out.tags, 3, "...with all three of its tags");
    assert_eq!(out.covered, 1);
    assert_eq!(budget.deferred(), 1, "b.rs waits for the next cycle");
    let queued = queued_deletes(&pool).await;
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0].0, "src/a.rs");
}
