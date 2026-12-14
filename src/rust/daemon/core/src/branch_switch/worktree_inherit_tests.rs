//! A worktree branch reads what it shares with the trunk THROUGH the trunk:
//! its reconcile tags only what differs (`worktree_inherit`).
//!
//! Measured 2026-12-14 on tecsul: 84% of the tags worktree branches held were
//! on the trunk's own generation, ~110k Qdrant points per agent worktree, each
//! tag a copy of the points inside Qdrant, and again when the prune took it off.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use git2::{Commit, Oid, Repository, Signature};
use wqm_common::hashing::compute_bytes_hash;

use crate::allowed_extensions::AllowedExtensions;
use crate::queue_operations::QueueManager;

use super::reconcile_worktree_branches;
use super::tests::{create_test_pool, insert_tracked_file, insert_watch_folder, setup_tables};
use super::worktree_inherit::{dirty_paths, select_inherited};

fn set(items: &[&str]) -> HashSet<String> {
    items.iter().map(|s| s.to_string()).collect()
}

#[test]
fn the_branch_inherits_what_it_neither_changed_nor_holds() {
    let trunk = set(&["a.rs", "b.rs", "c.rs", "d.rs", "e.rs"]);
    let inherited = select_inherited(
        trunk,
        &set(&["b.rs", "new.rs"]), // committed on the branch
        &set(&["c.rs"]),           // edited in the worktree, not committed
        &set(&["d.rs"]),           // a generation of its own already
    );
    assert_eq!(inherited, set(&["a.rs", "e.rs"]));
}

/// `src/<name>` files in one commit on `refname`.
fn commit(repo: &Repository, refname: &str, files: &[(&str, &str)], parents: &[&Commit]) -> Oid {
    let mut src = repo.treebuilder(None).unwrap();
    for (name, body) in files {
        src.insert(name, repo.blob(body.as_bytes()).unwrap(), 0o100644)
            .unwrap();
    }
    let src = src.write().unwrap();
    let mut root = repo.treebuilder(None).unwrap();
    root.insert("src", src, 0o040000).unwrap();
    let tree = repo.find_tree(root.write().unwrap()).unwrap();
    let sig = Signature::now("t", "t@t").unwrap();
    repo.commit(Some(refname), &sig, &sig, refname, &tree, parents)
        .unwrap()
}

/// A repo whose trunk `main` is followed from git (the main folder sits on
/// `develop`), a branch `feat` off it that edits `b.rs` and adds `n.rs`, and
/// `feat` checked out in a real linked worktree. The index holds the trunk.
struct Fixture {
    _tmp: tempfile::TempDir,
    main_repo: PathBuf,
    wt: PathBuf,
    pool: sqlx::SqlitePool,
    c0: Oid,
}

async fn fixture() -> Fixture {
    let tmp = tempfile::tempdir().unwrap();
    let main_repo = tmp.path().join("main");
    let repo = Repository::init(&main_repo).unwrap();
    let c0 = commit(
        &repo,
        "refs/heads/main",
        &[("a.rs", "fn a() {}"), ("b.rs", "fn b() {}")],
        &[],
    );
    let base = repo.find_commit(c0).unwrap();
    commit(
        &repo,
        "refs/heads/feat",
        &[
            ("a.rs", "fn a() {}"),
            ("b.rs", "fn b2() {}"),
            ("n.rs", "fn n() {}"),
        ],
        &[&base],
    );
    repo.reference("refs/heads/develop", c0, true, "").unwrap();
    repo.set_head("refs/heads/develop").unwrap();
    let wt = main_repo.join(".claude").join("worktrees").join("wt-feat");
    std::fs::create_dir_all(wt.parent().unwrap()).unwrap();
    let feat = repo.find_reference("refs/heads/feat").unwrap();
    let mut opts = git2::WorktreeAddOptions::new();
    opts.reference(Some(&feat));
    repo.worktree("wt-feat", &wt, Some(&opts)).unwrap();

    let pool = create_test_pool().await;
    setup_tables(&pool).await;
    insert_watch_folder(&pool, "w1", "t1", &main_repo.to_string_lossy()).await;
    let h = |b: &str| compute_bytes_hash(b.as_bytes());
    let trunk = ["main", "develop"];
    insert_tracked_file(&pool, "w1", &trunk, &h("fn a() {}"), "src/a.rs").await;
    insert_tracked_file(&pool, "w1", &trunk, &h("fn b() {}"), "src/b.rs").await;
    Fixture {
        _tmp: tmp,
        main_repo,
        wt,
        pool,
        c0,
    }
}

/// The paths the reconcile tagged `feat` on: per-file items and the bulk
/// by-hash op alike.
async fn reconcile(f: &Fixture) -> Vec<String> {
    let qm = QueueManager::new(f.pool.clone());
    reconcile_worktree_branches(
        &f.pool,
        &qm,
        "w1",
        "t1",
        "projects",
        &f.main_repo.to_string_lossy(),
        &AllowedExtensions::default(),
    )
    .await;
    let rows: Vec<(String, String)> =
        sqlx::query_as("SELECT item_type, payload_json FROM unified_queue WHERE tenant_id = 't1'")
            .fetch_all(&f.pool)
            .await
            .unwrap();
    let mut paths: Vec<String> = Vec::new();
    for (item_type, payload) in rows {
        let v: serde_json::Value = serde_json::from_str(&payload).unwrap();
        if item_type == "file" {
            paths.push(v["file_path"].as_str().unwrap().to_string());
        } else if let Some(bulk) = v.get("branch_membership") {
            assert_eq!(bulk["branch"], "feat", "{v}");
            for p in bulk["paths"].as_array().unwrap() {
                paths.push(p.as_str().unwrap().to_string());
            }
        }
    }
    paths.sort();
    paths
}

/// `a.rs` is the trunk's indexed content in a clean worktree: no tag, read
/// through the trunk. What the branch changed is indexed as before.
#[tokio::test]
async fn a_worktree_tags_only_what_differs_from_the_trunk() {
    let f = fixture().await;
    assert_eq!(
        dirty_paths(&f.wt),
        Some(HashSet::new()),
        "a fresh checkout is clean"
    );
    assert_eq!(reconcile(&f).await, vec!["src/b.rs", "src/n.rs"]);
}

/// Uncommitted content is the branch's own: an edited `a.rs` is not inherited.
#[tokio::test]
async fn an_uncommitted_edit_is_never_inherited() {
    let f = fixture().await;
    std::fs::write(f.wt.join("src/a.rs"), b"fn a_local() {}").unwrap();
    std::fs::write(f.wt.join("src/scratch.rs"), b"fn s() {}").unwrap();
    assert_eq!(
        dirty_paths(&f.wt),
        Some(set(&["src/a.rs", "src/scratch.rs"]))
    );
    let paths = reconcile(&f).await;
    assert!(paths.contains(&"src/a.rs".to_string()), "{paths:?}");
}

/// After a fetch the trunk's ref is ahead of what the index holds: the move
/// changed `a.rs`, but the index still serves the trunk's OLD `a.rs`, which is
/// exactly the branch's. Compared with the indexed tip, it is inherited.
#[tokio::test]
async fn the_inherited_set_compares_with_the_trunk_tip_the_index_holds() {
    let f = fixture().await;
    let repo = Repository::open(&f.main_repo).unwrap();
    let c0 = repo.find_commit(f.c0).unwrap();
    commit(
        &repo,
        "refs/heads/main",
        &[("a.rs", "fn a_next() {}"), ("b.rs", "fn b() {}")],
        &[&c0],
    );
    // Without a recorded tip, the ref decides: a.rs differs, so it is tagged.
    assert!(reconcile(&f).await.contains(&"src/a.rs".to_string()));

    sqlx::query("DELETE FROM unified_queue")
        .execute(&f.pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO branch_tips (watch_folder_id, branch, enqueued_tip, indexed_tip, updated_at)
         VALUES ('w1', 'main', ?1, ?1, '2026-12-14T00:00:00Z')",
    )
    .bind(f.c0.to_string())
    .execute(&f.pool)
    .await
    .unwrap();
    assert_eq!(reconcile(&f).await, vec!["src/b.rs", "src/n.rs"]);
}

#[test]
fn dirty_paths_are_relative_to_the_worktree_and_skip_ignored_files() {
    let tmp = tempfile::tempdir().unwrap();
    let root: &Path = tmp.path();
    let repo = Repository::init(root).unwrap();
    std::fs::write(root.join(".gitignore"), "target/\n").unwrap();
    std::fs::write(root.join("kept.rs"), "fn k() {}").unwrap();
    let mut index = repo.index().unwrap();
    index.add_path(Path::new(".gitignore")).unwrap();
    index.add_path(Path::new("kept.rs")).unwrap();
    index.write().unwrap();
    let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
    let sig = Signature::now("t", "t@t").unwrap();
    repo.commit(Some("HEAD"), &sig, &sig, "c", &tree, &[])
        .unwrap();
    std::fs::create_dir_all(root.join("target")).unwrap();
    std::fs::write(root.join("target/out.rs"), "x").unwrap();
    assert_eq!(dirty_paths(root), Some(HashSet::new()));
    std::fs::write(root.join("kept.rs"), "fn k2() {}").unwrap();
    assert_eq!(dirty_paths(root), Some(set(&["kept.rs"])));
}

/// `feat` once held its own `a.rs` (D) and reverted it to the trunk's content.
/// Nothing re-read it: the branch kept answering from D. With the trunk side
/// pinned to the indexed tip, the reconcile releases D and the branch reads
/// the trunk's `a.rs` again. Against the bare ref it does not (a trunk still
/// being indexed may hold the old content), so the pin is the precondition.
#[tokio::test]
async fn a_branch_back_on_the_trunks_content_releases_its_outdated_generation() {
    let f = fixture().await;
    let d = compute_bytes_hash(b"fn a_mine() {}");
    insert_tracked_file(&f.pool, "w1", &["feat"], &d, "src/a.rs").await;
    let releases = |pool: sqlx::SqlitePool| async move {
        let rows: Vec<(String, String, Option<String>)> = sqlx::query_as(
            "SELECT payload_json, branch, metadata FROM unified_queue \
             WHERE item_type = 'file' AND op = 'delete'",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        rows
    };

    let tagged = reconcile(&f).await;
    assert!(
        releases(f.pool.clone()).await.is_empty(),
        "no pin, no release"
    );
    assert!(!tagged.contains(&"src/a.rs".to_string()), "{tagged:?}");

    sqlx::query("DELETE FROM unified_queue")
        .execute(&f.pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO branch_tips (watch_folder_id, branch, enqueued_tip, indexed_tip, updated_at)
         VALUES ('w1', 'main', ?1, ?1, '2026-12-14T00:00:00Z')",
    )
    .bind(f.c0.to_string())
    .execute(&f.pool)
    .await
    .unwrap();
    super::worktree_inherit::RELEASES_ENABLED.with(|c| c.set(Some(false)));
    reconcile(&f).await;
    assert!(
        releases(f.pool.clone()).await.is_empty(),
        "under the `dry` policy the delete side would keep it: nothing enqueued"
    );
    sqlx::query("DELETE FROM unified_queue")
        .execute(&f.pool)
        .await
        .unwrap();

    super::worktree_inherit::RELEASES_ENABLED.with(|c| c.set(Some(true)));
    let tagged = reconcile(&f).await;
    super::worktree_inherit::RELEASES_ENABLED.with(|c| c.set(None));
    let released = releases(f.pool.clone()).await;
    assert_eq!(released.len(), 1, "{released:?}");
    let (payload, branch, metadata) = &released[0];
    assert!(payload.contains("src/a.rs"), "{payload}");
    assert_eq!(branch, "feat");
    let meta: serde_json::Value = serde_json::from_str(metadata.as_deref().unwrap()).unwrap();
    assert_eq!(
        meta["covered_by_live_generation"], true,
        "the trunk serves it"
    );
    assert_eq!(
        tagged,
        vec!["src/a.rs", "src/b.rs", "src/n.rs"],
        "a.rs only as the release (a delete), never tagged again"
    );
}
