//! Registering the same linked worktree more than once
//!
//! A session registers its worktree when it starts, and again whenever a
//! heartbeat is not acknowledged. Each repeat has to keep the stored watch
//! folder, which other tables reference, and has to leave the session live.

use git2::{Repository, Signature};
use sqlx::SqlitePool;
use tonic::Request;

use workspace_qdrant_core::git::{find_main_worktree_path, resolve_git_dir};
use workspace_qdrant_core::project_disambiguation::ProjectIdCalculator;
use workspace_qdrant_core::DaemonStateManager;

use crate::proto::project_service_server::ProjectService;
use crate::proto::{HeartbeatRequest, RegisterProjectRequest, RegisterProjectResponse};

use super::{create_test_watch_folder, ProjectServiceImpl};

const REMOTE: &str = "https://example.com/acme/widgets.git";
const SESSION: &str = "session-1";
const REGISTERED_AT: &str = "2026-01-01T00:00:00.000Z";

/// A registered main checkout with a linked worktree that is not registered
/// yet, on a database with the full schema.
struct Fixture {
    service: ProjectServiceImpl,
    pool: SqlitePool,
    worktree: String,
    main_tenant: String,
    remote: Option<&'static str>,
    _dir: tempfile::TempDir,
}

impl Fixture {
    async fn new(remote: Option<&'static str>) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let worktree = dir.path().join("widgets-feature");
        {
            let repo = Repository::init(dir.path().join("widgets")).unwrap();
            if let Some(url) = remote {
                repo.remote("origin", url).unwrap();
            }
            let tree_id = repo.treebuilder(None).unwrap().write().unwrap();
            let tree = repo.find_tree(tree_id).unwrap();
            let sig = Signature::now("t", "t@t").unwrap();
            repo.commit(Some("HEAD"), &sig, &sig, "c1", &tree, &[])
                .unwrap();
            repo.worktree("feature", &worktree, None).unwrap();
        }

        let state = DaemonStateManager::new(dir.path().join("state.db"))
            .await
            .unwrap();
        state.initialize().await.unwrap();
        let pool = state.pool().clone();

        // The main root exactly as the daemon derives it from the worktree.
        let git_dir = resolve_git_dir(&worktree).unwrap();
        let main_root = find_main_worktree_path(&git_dir).unwrap();
        let main_tenant = ProjectIdCalculator::new().calculate(&main_root, remote, None);
        create_test_watch_folder(&pool, &main_tenant, main_root.to_str().unwrap()).await;

        Self {
            service: ProjectServiceImpl::new(pool.clone()),
            pool,
            worktree: worktree.to_str().unwrap().to_string(),
            main_tenant,
            remote,
            _dir: dir,
        }
    }

    async fn register(&self, priority: &str) -> RegisterProjectResponse {
        let request = RegisterProjectRequest {
            session_id: Some(SESSION.to_string()),
            path: self.worktree.clone(),
            project_id: String::new(),
            name: None,
            git_remote: self.remote.map(str::to_string),
            register_if_new: false,
            priority: Some(priority.to_string()),
        };
        self.service
            .register_project(Request::new(request))
            .await
            .unwrap()
            .into_inner()
    }

    /// `(watch_id, created_at)` of the one row at the worktree's path.
    async fn worktree_row(&self) -> (String, String) {
        sqlx::query_as("SELECT watch_id, created_at FROM watch_folders WHERE path = ?1")
            .bind(&self.worktree)
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }

    /// Age the row and give it one child in every table that references it.
    async fn age_and_add_children(&self, watch_id: &str) {
        for sql in [
            "UPDATE watch_folders SET created_at = ?2 WHERE watch_id = ?1",
            "INSERT INTO project_components
                 (component_id, watch_folder_id, component_name, base_path, created_at, updated_at)
             VALUES (?1, ?1, 'core', 'src', ?2, ?2)",
            "INSERT INTO tracked_files
                 (watch_folder_id, relative_path, file_mtime, file_hash, created_at, updated_at)
             VALUES (?1, 'src/main.rs', ?2, 'hash', ?2, ?2)",
            "INSERT INTO branch_tips
                 (watch_folder_id, branch, enqueued_tip, indexed_tip, updated_at)
             VALUES (?1, 'feature', 'c1', 'c1', ?2)",
        ] {
            sqlx::query(sql)
                .bind(watch_id)
                .bind(REGISTERED_AT)
                .execute(&self.pool)
                .await
                .unwrap();
        }
    }

    /// Children left in `(project_components, tracked_files, branch_tips)`.
    async fn children(&self, watch_id: &str) -> (i64, i64, i64) {
        sqlx::query_as(
            "SELECT
                 (SELECT COUNT(*) FROM project_components WHERE watch_folder_id = ?1),
                 (SELECT COUNT(*) FROM tracked_files WHERE watch_folder_id = ?1),
                 (SELECT COUNT(*) FROM branch_tips WHERE watch_folder_id = ?1)",
        )
        .bind(watch_id)
        .fetch_one(&self.pool)
        .await
        .unwrap()
    }

    /// `is_active` of the main checkout and of the worktree.
    async fn activity(&self) -> Vec<i64> {
        sqlx::query_scalar(
            "SELECT is_active FROM watch_folders WHERE tenant_id = ?1 ORDER BY is_worktree",
        )
        .bind(&self.main_tenant)
        .fetch_all(&self.pool)
        .await
        .unwrap()
    }
}

#[tokio::test]
async fn registering_twice_keeps_the_watch_folder_and_its_children() {
    let fx = Fixture::new(Some(REMOTE)).await;
    let first = fx.register("high").await;
    assert!(first.created && first.is_worktree);
    let (watch_id, _) = fx.worktree_row().await;
    fx.age_and_add_children(&watch_id).await;

    let second = fx.register("high").await;

    assert!(!second.created && !second.newly_registered);
    assert!(second.is_active && second.is_worktree);
    assert_eq!(second.project_id, fx.main_tenant);
    assert_eq!(second.watch_path.as_deref(), Some(fx.worktree.as_str()));
    assert_eq!(fx.children(&watch_id).await, (1, 1, 1));
    assert_eq!(
        fx.worktree_row().await,
        (watch_id, REGISTERED_AT.to_string())
    );
}

#[tokio::test]
async fn a_repeat_makes_the_session_live_and_counts_it_once() {
    let fx = Fixture::new(Some(REMOTE)).await;
    fx.register("high").await;

    for _ in 0..2 {
        fx.register("high").await;
        assert_eq!(fx.activity().await, [1, 1], "one session, counted once");
    }

    let heartbeat = fx
        .service
        .heartbeat(Request::new(HeartbeatRequest {
            project_id: fx.main_tenant.clone(),
            session_id: Some(SESSION.to_string()),
        }))
        .await
        .unwrap()
        .into_inner();
    assert!(heartbeat.acknowledged);
}

#[tokio::test]
async fn a_repeat_without_a_git_remote_activates_the_main_project() {
    // The id then comes from the path, so the worktree computes one of its own.
    let fx = Fixture::new(None).await;
    fx.register("high").await;

    let second = fx.register("high").await;

    assert!(second.is_active);
    assert_eq!(second.project_id, fx.main_tenant);
    assert_eq!(fx.activity().await, [1, 1]);
}

#[tokio::test]
async fn a_normal_priority_repeat_activates_nothing() {
    let fx = Fixture::new(Some(REMOTE)).await;
    fx.register("normal").await;

    let second = fx.register("normal").await;

    assert!(!second.created && !second.is_active);
    assert_eq!(fx.activity().await, [0, 0]);
}
