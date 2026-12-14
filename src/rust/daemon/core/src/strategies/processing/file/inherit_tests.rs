//! Inherit before move: which heirs a trunk item hands its generation to.

use std::time::Duration;

use sqlx::sqlite::SqlitePoolOptions;
use sqlx::SqlitePool;
use wqm_common::constants::COLLECTION_PROJECTS;
use wqm_common::paths::RelativePath;

use super::*;
use crate::tracked_files_schema::ProcessingStatus;
use crate::unified_queue_schema::{ItemType, QueueOperation, QueueStatus};

fn item(metadata: Option<&str>) -> UnifiedQueueItem {
    UnifiedQueueItem {
        queue_id: "q".to_string(),
        idempotency_key: "k".to_string(),
        item_type: ItemType::File,
        op: QueueOperation::Add,
        tenant_id: "t".to_string(),
        collection: COLLECTION_PROJECTS.to_string(),
        status: QueueStatus::Pending,
        branch: "release".to_string(),
        payload_json: r#"{"file_path":"src/a.rs"}"#.to_string(),
        metadata: metadata.map(str::to_string),
        created_at: "2026-12-14T00:00:00Z".to_string(),
        updated_at: "2026-12-14T00:00:00Z".to_string(),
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

fn row(hash: &str, branches: &[&str]) -> TrackedFile {
    TrackedFile {
        file_id: 1,
        watch_folder_id: "w1".to_string(),
        relative_path: RelativePath::from_user_input("src/a.rs").unwrap(),
        branches: branches.iter().map(|b| b.to_string()).collect(),
        file_type: None,
        language: None,
        file_mtime: "2026-12-14T00:00:00Z".to_string(),
        file_hash: hash.to_string(),
        chunk_count: 1,
        chunking_method: None,
        chunker_version: None,
        lsp_status: ProcessingStatus::Done,
        treesitter_status: ProcessingStatus::Done,
        last_error: None,
        needs_reconcile: false,
        reconcile_reason: None,
        extension: None,
        is_test: false,
        collection: COLLECTION_PROJECTS.to_string(),
        base_point: Some("bp".to_string()),
        incremental: false,
        component: None,
        created_at: "2026-12-14T00:00:00Z".to_string(),
        updated_at: "2026-12-14T00:00:00Z".to_string(),
    }
}

/// The trunk's old generation `h-old` (tagged `release` and `feat`), and the
/// generation `wt-own` holds of its own.
async fn pool() -> SqlitePool {
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .acquire_timeout(Duration::from_secs(5))
        .connect("sqlite::memory:")
        .await
        .unwrap();
    sqlx::query(
        "CREATE TABLE tracked_files (watch_folder_id TEXT, relative_path TEXT, \
         file_hash TEXT, branches TEXT)",
    )
    .execute(&pool)
    .await
    .unwrap();
    for (hash, branches) in [
        ("h-old", r#"["release","feat"]"#),
        ("h-own", r#"["wt-own"]"#),
    ] {
        sqlx::query("INSERT INTO tracked_files VALUES ('w1', 'src/a.rs', ?1, ?2)")
            .bind(hash)
            .bind(branches)
            .execute(&pool)
            .await
            .unwrap();
    }
    pool
}

const META: &str = r#"{"worktree_membership":true,"inherit":{"hash":"h-old","branches":["wt-a","wt-own","feat","wt-a","release","wt-b"]}}"#;

#[test]
fn an_item_names_its_heirs_and_their_generation() {
    assert_eq!(
        inheritance_of(&item(Some(META))),
        Some(Inheritance {
            hash: "h-old".to_string(),
            branches: ["wt-a", "wt-own", "feat", "wt-a", "release", "wt-b"]
                .map(str::to_string)
                .to_vec(),
        })
    );
    assert_eq!(inheritance_of(&item(None)), None);
    assert_eq!(
        inheritance_of(&item(Some(r#"{"reason":"branch_prune"}"#))),
        None
    );
    let none = r#"{"inherit":{"hash":"h","branches":[]}}"#;
    assert_eq!(
        inheritance_of(&item(Some(none))),
        None,
        "no heir, no inheritance"
    );
}

/// Only a branch that holds no generation of the path inherits: not the
/// trunk leaving, not a branch on the row already, not one with its own
/// content; each heir once.
#[tokio::test]
async fn heirs_are_the_branches_holding_no_generation() {
    let pool = pool().await;
    let existing = row("h-old", &["release", "feat"]);
    let heirs = heirs_to_add(
        &pool,
        &item(Some(META)),
        "w1",
        "src/a.rs",
        &existing,
        &["release".to_string()],
    )
    .await
    .unwrap();
    assert_eq!(heirs, vec!["wt-a".to_string(), "wt-b".to_string()]);
}

/// The follower read `h-old`; when the row the write sees is another
/// generation, nobody inherits it.
#[tokio::test]
async fn a_generation_other_than_the_planned_one_is_never_handed_over() {
    let pool = pool().await;
    let existing = row("h-new", &["release"]);
    let heirs = heirs_to_add(
        &pool,
        &item(Some(META)),
        "w1",
        "src/a.rs",
        &existing,
        &["release".to_string()],
    )
    .await
    .unwrap();
    assert!(heirs.is_empty(), "got {heirs:?}");
}

/// No `inherit` field (every item but the trunk follower's): nothing to do,
/// and no query.
#[tokio::test]
async fn an_item_without_heirs_adds_none() {
    let pool = pool().await;
    let existing = row("h-old", &["release", "feat"]);
    let heirs = heirs_to_add(
        &pool,
        &item(Some(r#"{"reason":"branch_prune"}"#)),
        "w1",
        "src/a.rs",
        &existing,
        &["release".to_string()],
    )
    .await
    .unwrap();
    assert!(heirs.is_empty());
}
