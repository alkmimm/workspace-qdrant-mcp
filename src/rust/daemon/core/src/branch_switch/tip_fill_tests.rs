//! The trunk's whole tip against what the index holds of it.

use std::path::Path;

use sqlx::SqlitePool;

use crate::allowed_extensions::AllowedExtensions;
use crate::branch_switch::branch_tips_tests::{commit, h};
use crate::branch_switch::tests::{
    create_test_pool, insert_tracked_file, insert_watch_folder, setup_tables,
};
use crate::branch_switch::BranchTipFollower;
use crate::queue_operations::QueueManager;

/// A repository whose main folder is on `develop`, its trunk `main` at a tip
/// with `files`, and the index of a project on it.
struct Fixture {
    _dir: tempfile::TempDir,
    stage: tempfile::TempDir,
    repo: git2::Repository,
    tip: git2::Oid,
    pool: SqlitePool,
    qm: QueueManager,
}

impl Fixture {
    async fn new(files: &[(&str, &str)]) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("repo");
        std::fs::create_dir_all(&root).unwrap();
        let repo = git2::Repository::init(&root).unwrap();
        let tip = commit(&repo, files, None);
        for branch in ["main", "develop"] {
            repo.reference(&format!("refs/heads/{branch}"), tip, true, "")
                .unwrap();
        }
        // Local and origin agree: a first sighting has no move to diff.
        repo.reference("refs/remotes/origin/main", tip, true, "")
            .unwrap();
        repo.set_head("refs/heads/develop").unwrap();
        std::fs::write(root.join(".gitignore"), "ignored.rs\n").unwrap();
        let pool = create_test_pool().await;
        setup_tables(&pool).await;
        insert_watch_folder(&pool, "w1", "t1", &root.to_string_lossy()).await;
        let qm = QueueManager::new(pool.clone());
        Self {
            _dir: dir,
            stage: tempfile::tempdir().unwrap(),
            repo,
            tip,
            pool,
            qm,
        }
    }

    fn follower(&self) -> BranchTipFollower {
        BranchTipFollower::new(self.stage.path().to_path_buf())
    }

    async fn tick(&self, follower: &mut BranchTipFollower) -> usize {
        follower
            .tick(&self.pool, &self.qm, &AllowedExtensions::default())
            .await
    }

    /// `(op, branch, path, staged bytes)` of every queued item, by path.
    async fn queued(&self) -> Vec<(String, String, String, Vec<u8>)> {
        let rows: Vec<(String, String, String, String)> = sqlx::query_as(
            "SELECT op, branch, file_path, metadata FROM unified_queue ORDER BY file_path",
        )
        .fetch_all(&self.pool)
        .await
        .unwrap();
        rows.into_iter()
            .map(|(op, branch, rel, meta)| {
                let meta: serde_json::Value = serde_json::from_str(&meta).unwrap();
                let staged = Path::new(meta["read_root"].as_str().unwrap()).join(&rel);
                (op, branch, rel, std::fs::read(staged).unwrap())
            })
            .collect()
    }
}

fn add(rel: &str, content: &str) -> (String, String, String, Vec<u8>) {
    (
        "add".into(),
        "main".into(),
        rel.into(),
        content.as_bytes().to_vec(),
    )
}

/// Live 2026-12-16: 109 files of tecsul's trunk were in its tip and held by 127
/// agent branches, but never tagged on the trunk: the move that added them was
/// pulled into the local trunk while the follower had not seen it. The recorded
/// tip was current, so nothing looked again. Ignored and disallowed files stay
/// out, and another branch's holes are not the follower's business.
#[tokio::test]
async fn the_trunks_missing_files_join_once_even_at_a_recorded_tip() {
    let f = Fixture::new(&[
        ("a.rs", "1"),
        ("ignored.rs", "1"),
        ("key.pem", "1"),
        ("sibling.rs", "1"),
        ("unseen.rs", "1"),
    ])
    .await;
    f.repo
        .reference("refs/heads/feat", f.tip, true, "")
        .unwrap();
    insert_tracked_file(&f.pool, "w1", &["main", "feat"], &h("1"), "a.rs").await;
    // Another branch holds it; the trunk does not.
    insert_tracked_file(&f.pool, "w1", &["develop"], &h("1"), "sibling.rs").await;
    sqlx::query(
        "INSERT INTO branch_tips (watch_folder_id, branch, enqueued_tip, indexed_tip, updated_at)
         VALUES ('w1', 'main', ?1, ?1, '2026-12-16T00:00:00Z')",
    )
    .bind(f.tip.to_string())
    .execute(&f.pool)
    .await
    .unwrap();

    let mut follower = f.follower();
    assert_eq!(f.tick(&mut follower).await, 2, "sibling.rs and unseen.rs");
    assert_eq!(
        f.queued().await,
        vec![add("sibling.rs", "1"), add("unseen.rs", "1")]
    );

    // Compared once per process, though neither item has landed yet.
    sqlx::query("DELETE FROM unified_queue")
        .execute(&f.pool)
        .await
        .unwrap();
    assert_eq!(f.tick(&mut follower).await, 0);
    // A restart compares again, and takes what is still missing.
    insert_tracked_file(&f.pool, "w1", &["main"], &h("1"), "unseen.rs").await;
    assert_eq!(f.tick(&mut f.follower()).await, 1, "sibling.rs");
}

/// A failed item keeps its place in the queue, so the same path never enters
/// again. Waiting for it would hash the whole trunk on every pass.
#[tokio::test]
async fn an_item_stuck_in_the_queue_does_not_repeat_the_comparison() {
    let f = Fixture::new(&[("a.rs", "1"), ("b.rs", "1"), ("stuck.rs", "1")]).await;
    insert_tracked_file(&f.pool, "w1", &["main"], &h("1"), "a.rs").await;
    super::super::indexed_tip::record_enqueued(&f.pool, "w1", "main", &f.tip.to_string())
        .await
        .unwrap();
    assert_eq!(f.tick(&mut f.follower()).await, 2, "b.rs and stuck.rs");
    sqlx::query("UPDATE unified_queue SET status = 'failed' WHERE file_path = 'stuck.rs'")
        .execute(&f.pool)
        .await
        .unwrap();
    sqlx::query("DELETE FROM unified_queue WHERE file_path = 'b.rs'")
        .execute(&f.pool)
        .await
        .unwrap();

    let mut restarted = f.follower();
    assert_eq!(f.tick(&mut restarted).await, 1, "b.rs; stuck.rs is refused");
    sqlx::query("DELETE FROM unified_queue WHERE file_path = 'b.rs'")
        .execute(&f.pool)
        .await
        .unwrap();
    assert_eq!(f.tick(&mut restarted).await, 0, "compared already");
}
