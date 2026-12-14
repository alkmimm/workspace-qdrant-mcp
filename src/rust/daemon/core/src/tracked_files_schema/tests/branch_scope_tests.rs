use super::super::*;
use super::{create_test_pool, setup_tables};

async fn track(pool: &sqlx::SqlitePool, path: &str, branch: &str, hash: &str) {
    insert_tracked_file(
        pool,
        "w1",
        path,
        Some(branch),
        Some("code"),
        Some("typescript"),
        "2026-10-03T00:00:00Z",
        hash,
        1,
        Some("tree_sitter"),
        ProcessingStatus::Done,
        ProcessingStatus::Done,
        None,
        None,
        false,
        None,
        None,
    )
    .await
    .expect("insert");
}

/// Regression (2026-10-03): the startup recovery compares rows with the MAIN
/// folder, which is the checkout of its HEAD branch only. Scoped to that
/// branch, it no longer sees a linked worktree's generations — a
/// worktree-only file (`sync.ts`) read as deleted and a divergent one
/// (`page.tsx`) as modified at every restart.
#[tokio::test]
async fn tracked_files_with_hashes_scopes_to_one_branch() {
    let pool = create_test_pool().await;
    setup_tables(&pool).await;

    track(&pool, "app/page.tsx", "develop", "h-develop").await;
    track(&pool, "app/page.tsx", "feat/x", "h-feat").await;
    track(&pool, "app/lib/actions/sync.ts", "feat/x", "h-sync").await;

    let mut develop = get_tracked_files_with_hashes(&pool, "w1", Some("develop"))
        .await
        .unwrap();
    develop.sort();
    assert_eq!(develop.len(), 1, "got {develop:?}");
    assert_eq!(develop[0].0, "app/page.tsx");
    assert_eq!(develop[0].1, "h-develop");

    let feat = get_tracked_files_with_hashes(&pool, "w1", Some("feat/x"))
        .await
        .unwrap();
    assert_eq!(feat.len(), 2, "both feat/x generations: {feat:?}");

    // No branch to scope by (non-git folder, detached HEAD): every row.
    let all = get_tracked_files_with_hashes(&pool, "w1", None)
        .await
        .unwrap();
    assert_eq!(all.len(), 3);
}

/// A row-level branch prune drops every dead tag of a row in one update, and
/// deletes the row only once no tag is left.
#[tokio::test]
async fn remove_branches_drops_the_whole_set_and_the_row_last() {
    let pool = create_test_pool().await;
    setup_tables(&pool).await;
    track(&pool, "src/a.rs", "live", "h-a").await;
    sqlx::query(r#"UPDATE tracked_files SET branches = '["dead-1","live","dead-2"]'"#)
        .execute(&pool)
        .await
        .unwrap();
    let file_id: i64 = sqlx::query_scalar("SELECT file_id FROM tracked_files")
        .fetch_one(&pool)
        .await
        .unwrap();
    let branches = |xs: &[&str]| xs.iter().map(|s| s.to_string()).collect::<Vec<_>>();

    let left = remove_branches_from_tracked_file(&pool, file_id, &branches(&["dead-2", "dead-1"]))
        .await
        .unwrap();
    assert_eq!(left, 1);
    let set: String = sqlx::query_scalar("SELECT branches FROM tracked_files WHERE file_id = ?1")
        .bind(file_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(set, r#"["live"]"#);

    let left = remove_branches_from_tracked_file(&pool, file_id, &branches(&["live"]))
        .await
        .unwrap();
    assert_eq!(left, 0);
    let rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM tracked_files")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(rows, 0, "the emptied row is deleted");
}

/// The trunk leaving a generation hands it to the branches that inherited it,
/// in the same statement: the row never passes through "no tag" (which would
/// delete it) and the heirs never pass through "untagged".
#[tokio::test]
async fn an_edit_takes_the_trunk_off_and_puts_the_heirs_on_in_one_write() {
    let pool = create_test_pool().await;
    setup_tables(&pool).await;
    track(&pool, "src/a.rs", "main", "h-a").await;
    let file_id: i64 = sqlx::query_scalar("SELECT file_id FROM tracked_files")
        .fetch_one(&pool)
        .await
        .unwrap();
    let branches = |xs: &[&str]| xs.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    let read = || async {
        sqlx::query_scalar::<_, String>("SELECT branches FROM tracked_files WHERE file_id = ?1")
            .bind(file_id)
            .fetch_one(&pool)
            .await
            .unwrap()
    };

    let left = edit_tracked_file_branches(
        &pool,
        file_id,
        &branches(&["main"]),
        &branches(&["wt-a", "wt-b", "wt-a"]),
    )
    .await
    .unwrap();
    assert_eq!(
        left, 2,
        "the only tag left, the heirs arrived: the row stays"
    );
    assert_eq!(read().await, r#"["wt-a","wt-b"]"#);

    let left = edit_tracked_file_branches(&pool, file_id, &[], &branches(&["wt-b"]))
        .await
        .unwrap();
    assert_eq!(left, 2, "an heir already on the row is not added twice");
    assert_eq!(read().await, r#"["wt-a","wt-b"]"#);
}
