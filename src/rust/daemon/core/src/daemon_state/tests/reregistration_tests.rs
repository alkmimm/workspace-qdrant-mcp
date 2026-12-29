//! Registering a path that already has a watch folder must keep that row.
//!
//! The write used to be `INSERT OR REPLACE`, which deletes the stored row before
//! inserting the new one. The tables that reference `watch_folders` then refused
//! the delete (`FOREIGN KEY constraint failed`) or silently lost their rows, so
//! every row here has child rows.

use super::*;
use chrono::DateTime;

const MAIN: &str = "/repos/project";
const WORKTREE: &str = "/repos/project-feature";
const TENANT: &str = "shared-tenant";

/// The tables that reference `watch_folders` by `watch_folder_id`.
const CHILD_TABLES: [&str; 3] = ["project_components", "tracked_files", "branch_tips"];

fn registered_at() -> DateTime<Utc> {
    "2026-01-01T00:00:00Z".parse().unwrap()
}

fn main_checkout() -> WatchFolderRecord {
    make_test_watch_folder("main", MAIN, TENANT)
}

/// Every column a repeated registration could reset has a non-default value.
fn worktree_of_main() -> WatchFolderRecord {
    WatchFolderRecord {
        is_active: true,
        is_paused: true,
        pause_start_time: Some(registered_at()),
        last_commit_hash: Some("c0".to_string()),
        is_git_tracked: true,
        is_worktree: true,
        main_worktree_watch_id: Some("main".to_string()),
        created_at: registered_at(),
        updated_at: registered_at(),
        last_scan: Some(registered_at()),
        ..make_test_watch_folder("worktree", WORKTREE, TENANT)
    }
}

/// A main checkout and its worktree, each referenced by every child table.
async fn manager_with_worktree(dir: &tempfile::TempDir) -> DaemonStateManager {
    let manager = DaemonStateManager::new(dir.path().join("state.db"))
        .await
        .unwrap();
    manager.initialize().await.unwrap();

    for record in [main_checkout(), worktree_of_main()] {
        let watch_id = manager.store_watch_folder(&record).await.unwrap();
        assert_eq!(watch_id, record.watch_id, "a new path keeps its own id");
        insert_child_rows(&manager, &watch_id).await;
    }
    manager
}

async fn insert_child_rows(manager: &DaemonStateManager, watch_id: &str) {
    for sql in [
        "INSERT INTO project_components
             (component_id, watch_folder_id, component_name, base_path, created_at, updated_at)
         VALUES (?1, ?1, 'core', 'src', '2026-01-01', '2026-01-01')",
        "INSERT INTO tracked_files
             (watch_folder_id, relative_path, file_mtime, file_hash, created_at, updated_at)
         VALUES (?1, 'src/main.rs', '2026-01-01', 'hash', '2026-01-01', '2026-01-01')",
        "INSERT INTO branch_tips
             (watch_folder_id, branch, enqueued_tip, indexed_tip, updated_at)
         VALUES (?1, 'feature', 'c0', 'c0', '2026-01-01')",
    ] {
        sqlx::query(sql)
            .bind(watch_id)
            .execute(manager.pool())
            .await
            .unwrap();
    }
}

async fn assert_keeps_child_rows(manager: &DaemonStateManager, watch_id: &str) {
    for table in CHILD_TABLES {
        let sql = format!("SELECT COUNT(*) FROM {table} WHERE watch_folder_id = ?1");
        let count: i64 = sqlx::query_scalar(&sql)
            .bind(watch_id)
            .fetch_one(manager.pool())
            .await
            .unwrap();
        assert_eq!(count, 1, "{table} lost its row for {watch_id}");
    }
}

async fn stored(manager: &DaemonStateManager, watch_id: &str) -> WatchFolderRecord {
    manager.get_watch_folder(watch_id).await.unwrap().unwrap()
}

// ── store_watch_folder ──────────────────────────────────────────────

#[tokio::test]
async fn known_path_under_a_new_id_keeps_its_row_and_children() {
    let dir = tempdir().unwrap();
    let manager = manager_with_worktree(&dir).await;

    let again = WatchFolderRecord {
        watch_id: "another-id".to_string(),
        last_commit_hash: Some("c1".to_string()),
        created_at: Utc::now(),
        ..worktree_of_main()
    };
    let watch_id = manager.store_watch_folder(&again).await.unwrap();

    assert_eq!(watch_id, "worktree", "the id of the stored row is returned");
    assert!(manager
        .get_watch_folder("another-id")
        .await
        .unwrap()
        .is_none());
    let row = stored(&manager, "worktree").await;
    assert_eq!(row.created_at, registered_at());
    assert_eq!(row.last_commit_hash.as_deref(), Some("c1"));
    assert_keeps_child_rows(&manager, "worktree").await;
}

#[tokio::test]
async fn storing_a_main_checkout_again_keeps_what_points_at_it() {
    let dir = tempdir().unwrap();
    let manager = manager_with_worktree(&dir).await;

    // Same id and same path: REPLACE still fired ON DELETE CASCADE / SET NULL.
    manager.store_watch_folder(&main_checkout()).await.unwrap();

    assert_keeps_child_rows(&manager, "main").await;
    let worktree = stored(&manager, "worktree").await;
    assert_eq!(worktree.main_worktree_watch_id.as_deref(), Some("main"));
}

// ── refresh_registered_worktree ─────────────────────────────────────

#[tokio::test]
async fn refresh_changes_only_the_activity() {
    let dir = tempdir().unwrap();
    let manager = manager_with_worktree(&dir).await;

    let tenant = manager
        .refresh_registered_worktree(WORKTREE, Some("c1"), true)
        .await
        .unwrap();

    assert_eq!(tenant.as_deref(), Some(TENANT));
    let row = stored(&manager, "worktree").await;
    assert!(row.last_activity_at.is_some());
    let expected = WatchFolderRecord {
        last_activity_at: row.last_activity_at,
        last_commit_hash: Some("c1".to_string()),
        updated_at: row.updated_at,
        ..worktree_of_main()
    };
    assert_eq!(format!("{row:?}"), format!("{expected:?}"));
    assert_keeps_child_rows(&manager, "worktree").await;
}

#[tokio::test]
async fn refresh_without_activation_records_no_activity() {
    let dir = tempdir().unwrap();
    let manager = manager_with_worktree(&dir).await;

    let tenant = manager
        .refresh_registered_worktree(WORKTREE, None, false)
        .await
        .unwrap();

    assert_eq!(tenant.as_deref(), Some(TENANT));
    let row = stored(&manager, "worktree").await;
    assert!(row.last_activity_at.is_none());
    assert_eq!(
        row.last_commit_hash.as_deref(),
        Some("c0"),
        "an unreadable HEAD must not erase the known commit"
    );
}

#[tokio::test]
async fn refresh_turns_a_switched_off_worktree_back_on() {
    let dir = tempdir().unwrap();
    let manager = manager_with_worktree(&dir).await;
    // What the daemon does to a worktree whose directory disappears.
    manager.archive_watch_folder("worktree").await.unwrap();
    manager
        .set_watch_folder_enabled("worktree", false)
        .await
        .unwrap();

    manager
        .refresh_registered_worktree(WORKTREE, Some("c1"), true)
        .await
        .unwrap();

    let row = stored(&manager, "worktree").await;
    assert!(row.enabled);
    assert!(!row.is_archived);
}

#[tokio::test]
async fn refresh_reports_a_path_without_a_project_row() {
    let dir = tempdir().unwrap();
    let manager = manager_with_worktree(&dir).await;
    let library = WatchFolderRecord {
        collection: "libraries".to_string(),
        enabled: false,
        ..make_test_watch_folder("library", "/docs/manuals", "manuals")
    };
    manager.store_watch_folder(&library).await.unwrap();

    for path in ["/repos/unknown", "/docs/manuals"] {
        let tenant = manager
            .refresh_registered_worktree(path, Some("c1"), true)
            .await
            .unwrap();
        assert!(tenant.is_none(), "{path} is not a registered project");
    }
    assert!(!stored(&manager, "library").await.enabled);
}
