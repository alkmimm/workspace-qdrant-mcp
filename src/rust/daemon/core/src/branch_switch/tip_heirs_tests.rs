//! Inherit before move: a trunk move names the branches that take over the
//! generation it leaves.

use std::collections::{HashMap, HashSet};

use crate::allowed_extensions::AllowedExtensions;
use crate::queue_operations::QueueManager;

use super::super::branch_tips_tests::{commit, h};
use super::super::tests::{
    create_test_pool, insert_tracked_file, insert_watch_folder, setup_tables,
};
use super::super::BranchTipFollower;
use super::{heir_candidates, refresh_pending_heirs, Heirs};

#[test]
fn candidates_are_the_served_branches_git_still_has_but_the_trunk() {
    let oid = git2::Oid::zero();
    let local: HashMap<String, git2::Oid> = ["main", "wt-a", "wt-b", "develop"]
        .iter()
        .map(|b| (b.to_string(), oid))
        .collect();
    let tagged = ["main".to_string(), "wt-b".to_string(), "gone".to_string()];
    let checked_out: HashSet<String> = ["develop", "wt-a", "wt-b"]
        .iter()
        .map(|b| b.to_string())
        .collect();
    assert_eq!(
        heir_candidates("main", &tagged, &checked_out, &local),
        vec!["develop", "wt-a", "wt-b"]
    );
}

/// `main` (followed at origin, the main folder on `develop`) moves `a.rs` and
/// deletes `gone.rs`. `wt-a` (a worktree, no tag at all) reads both through
/// main; `wt-b` holds its own `a.rs` but reads `gone.rs` through main;
/// `develop` holds both. Each item names exactly the branches that inherit.
#[tokio::test]
async fn a_trunk_move_names_the_branches_that_inherit_what_it_leaves() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("repo");
    let repo = git2::Repository::init(&root).unwrap();
    let c1 = commit(&repo, &[("a.rs", "1"), ("gone.rs", "g")], None);
    let c2 = commit(&repo, &[("a.rs", "2")], Some(c1));
    let b1 = commit(&repo, &[("a.rs", "x"), ("gone.rs", "g")], Some(c1));
    repo.reference("refs/heads/main", c1, true, "").unwrap();
    repo.reference("refs/remotes/origin/main", c2, true, "")
        .unwrap();
    repo.reference("refs/heads/develop", c1, true, "").unwrap();
    repo.reference("refs/heads/wt-a", c1, true, "").unwrap();
    repo.reference("refs/heads/wt-b", b1, true, "").unwrap();
    repo.set_head("refs/heads/develop").unwrap();
    let wt_ref = repo.find_reference("refs/heads/wt-a").unwrap();
    let mut opts = git2::WorktreeAddOptions::new();
    opts.reference(Some(&wt_ref));
    repo.worktree("wt-a", &dir.path().join("wt-a"), Some(&opts))
        .unwrap();

    let pool = create_test_pool().await;
    setup_tables(&pool).await;
    insert_watch_folder(&pool, "w1", "t1", &root.to_string_lossy()).await;
    insert_tracked_file(&pool, "w1", &["main", "develop"], &h("1"), "a.rs").await;
    insert_tracked_file(&pool, "w1", &["main", "develop"], &h("g"), "gone.rs").await;
    insert_tracked_file(&pool, "w1", &["wt-b"], &h("x"), "a.rs").await;

    let stage = tempfile::tempdir().unwrap();
    let qm = QueueManager::new(pool.clone());
    let ext = AllowedExtensions::default();
    let mut follower = BranchTipFollower::new(stage.path().to_path_buf());
    assert_eq!(follower.tick(&pool, &qm, &ext).await, 2, "a.rs and gone.rs");

    let rows: Vec<(String, String, String, Option<String>)> =
        sqlx::query_as("SELECT op, branch, payload_json, metadata FROM unified_queue")
            .fetch_all(&pool)
            .await
            .unwrap();
    let inherit = |rel: &str| -> serde_json::Value {
        let row = rows.iter().find(|r| r.2.contains(rel)).expect(rel);
        assert_eq!(row.1, "main", "{row:?}");
        let meta: serde_json::Value = serde_json::from_str(row.3.as_deref().unwrap()).unwrap();
        meta["inherit"].clone()
    };
    assert_eq!(
        inherit("a.rs"),
        serde_json::json!({"hash": h("1"), "branches": ["wt-a"]}),
        "wt-b holds its own a.rs, develop holds main's"
    );
    let gone = inherit("gone.rs");
    assert_eq!(
        gone,
        serde_json::json!({"hash": h("g"), "branches": ["wt-a", "wt-b"]})
    );
    let untag = rows.iter().find(|r| r.2.contains("gone.rs")).unwrap();
    assert_eq!(untag.0, "delete");
    let meta: serde_json::Value = serde_json::from_str(untag.3.as_deref().unwrap()).unwrap();
    assert_eq!(
        meta["reason"], "branch_prune",
        "still the prune's per-branch delete"
    );
}

/// An untag carries no tip: a later move's untag of the same path is the same
/// queue item, which kept the first plan's heirs. A branch that began to read
/// the path in between was never handed it. The pending item takes the heirs
/// named now; one already running is left alone.
#[tokio::test]
async fn an_untag_already_pending_takes_the_heirs_named_now() {
    let pool = create_test_pool().await;
    setup_tables(&pool).await;
    let qm = QueueManager::new(pool.clone());
    let first = Heirs {
        hash: h("g"),
        branches: vec!["wt-a".to_string()],
    };
    let mut metadata: serde_json::Value = serde_json::from_str(
        crate::startup::reconciliation::branch_prune::BRANCH_PRUNE_DELETE_METADATA,
    )
    .unwrap();
    metadata["inherit"] = first.to_json();
    let payload = crate::startup::reconciliation::branch_prune::build_prune_delete_payload(
        &wqm_common::paths::RelativePath::from_user_input("gone.rs").unwrap(),
        "main",
    )
    .unwrap();
    let (queue_id, new) = qm
        .enqueue_unified(
            crate::unified_queue_schema::ItemType::File,
            crate::unified_queue_schema::QueueOperation::Delete,
            "t1",
            "projects",
            &payload,
            Some("main"),
            Some(metadata.to_string().as_str()),
        )
        .await
        .unwrap();
    assert!(new);
    let meta = |pool: sqlx::SqlitePool, id: String| async move {
        let m: String =
            sqlx::query_scalar("SELECT metadata FROM unified_queue WHERE queue_id = ?1")
                .bind(id)
                .fetch_one(&pool)
                .await
                .unwrap();
        serde_json::from_str::<serde_json::Value>(&m).unwrap()
    };

    let now = Heirs {
        hash: h("g"),
        branches: vec!["wt-a".to_string(), "wt-c".to_string()],
    };
    assert!(refresh_pending_heirs(&pool, &queue_id, &now).await.unwrap());
    let m = meta(pool.clone(), queue_id.clone()).await;
    assert_eq!(m["inherit"], now.to_json());
    assert_eq!(m["reason"], "branch_prune", "the rest of the item is kept");

    sqlx::query("UPDATE unified_queue SET status = 'in_progress' WHERE queue_id = ?1")
        .bind(&queue_id)
        .execute(&pool)
        .await
        .unwrap();
    let later = Heirs {
        hash: h("g"),
        branches: vec!["wt-d".to_string()],
    };
    assert!(!refresh_pending_heirs(&pool, &queue_id, &later)
        .await
        .unwrap());
    assert_eq!(meta(pool, queue_id).await["inherit"], now.to_json());
}
