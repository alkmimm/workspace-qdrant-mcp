//! Worktree auto-registration and metadata lookup
//!
//! Handles detection and registration of git worktrees as additional watch roots
//! for existing projects. When a session starts in a worktree whose main project
//! is already registered, the worktree is automatically registered under the same
//! tenant_id.

use std::path::{Path, PathBuf};

use chrono::Utc;
use tonic::Status;
use tracing::{debug, error, info};
use uuid::Uuid;

use workspace_qdrant_core::{
    daemon_state::WatchFolderRecord,
    git::{detect_git_status, find_main_worktree_path, resolve_git_dir},
    project_disambiguation::ProjectIdCalculator,
};
use wqm_common::constants::COLLECTION_PROJECTS;
use wqm_common::paths::CanonicalPath;
use wqm_common::project_id::detect_git_remote;

use super::ProjectServiceImpl;

/// Worktree metadata for populating response fields on existing entries.
pub(super) struct WatchMetadata {
    pub is_worktree: bool,
    pub watch_path: Option<String>,
}

/// Result of a worktree auto-registration attempt.
pub(super) enum WorktreeResult {
    /// The path is a worktree and was successfully auto-registered.
    Registered {
        canonical_path: String,
        is_high_priority: bool,
    },
    /// The path is a worktree that already had a watch folder, which was kept.
    /// `tenant_id` is the stored one.
    AlreadyRegistered { tenant_id: String },
    /// The path is not a worktree, or the main project is not registered.
    NotApplicable,
}

impl ProjectServiceImpl {
    /// Register a linked worktree as a watch folder of its main project.
    ///
    /// Safe to repeat: a path that already has a watch folder keeps it, and only
    /// its activity is refreshed. Any other worktree gets a new watch folder that
    /// shares the main project's tenant_id, provided that project is registered.
    pub(super) async fn try_worktree_auto_register(
        &self,
        effective_path: &Path,
        is_high_priority: bool,
    ) -> Result<WorktreeResult, Status> {
        let git_status = detect_git_status(effective_path);
        if !git_status.is_worktree {
            return Ok(WorktreeResult::NotApplicable);
        }
        let Some(main_root) = resolve_main_root(effective_path)? else {
            return Ok(WorktreeResult::NotApplicable);
        };

        // Build a CanonicalPath for the worktree path using purely
        // syntactic normalization (spec §3.1). Replaces a former
        // fs-canonicalization + to_string_lossy binding pattern that was
        // both a Category A storage-derivation site and a §3.2.2
        // rule-4 violation. See spec §16 for the full design.
        let canonical_str = build_worktree_canonical_str(effective_path)?;

        if let Some(tenant_id) = self
            .refresh_worktree_record(
                &canonical_str,
                git_status.commit_hash.as_deref(),
                is_high_priority,
            )
            .await?
        {
            info!(
                "Worktree already registered: {} for project {}",
                canonical_str, tenant_id
            );
            return Ok(WorktreeResult::AlreadyRegistered { tenant_id });
        }

        // Compute the tenant_id for the main worktree
        let main_remote = detect_git_remote(&main_root);
        let calculator = ProjectIdCalculator::new();
        let main_tenant_id = calculator.calculate(&main_root, main_remote.as_deref(), None);

        // Look up the main project's watch folder by tenant_id
        let main_record = match self.find_watch_folder_by_tenant(&main_tenant_id).await? {
            Some(r) => r,
            None => {
                info!(
                    path = %effective_path.display(),
                    main_tenant_id = %main_tenant_id,
                    "Worktree detected but main project not registered"
                );
                return Ok(WorktreeResult::NotApplicable);
            }
        };

        self.store_worktree_record(
            &canonical_str,
            &main_tenant_id,
            &main_record,
            git_status.commit_hash,
            is_high_priority,
        )
        .await?;

        info!(
            "Auto-registering worktree: {} for project {}",
            canonical_str, main_tenant_id
        );

        Ok(WorktreeResult::Registered {
            canonical_path: canonical_str,
            is_high_priority,
        })
    }

    /// Refresh the watch folder already stored at a worktree path, if any.
    ///
    /// Returns its tenant_id, or `None` when the path is not registered yet.
    async fn refresh_worktree_record(
        &self,
        canonical_str: &str,
        commit_hash: Option<&str>,
        is_high_priority: bool,
    ) -> Result<Option<String>, Status> {
        self.state_manager
            .refresh_registered_worktree(canonical_str, commit_hash, is_high_priority)
            .await
            .map_err(|e| {
                error!("Failed to refresh worktree watch folder: {e}");
                Status::internal(format!("Failed to refresh worktree watch folder: {e}"))
            })
    }

    async fn store_worktree_record(
        &self,
        canonical_str: &str,
        main_tenant_id: &str,
        main_record: &WatchFolderRecord,
        commit_hash: Option<String>,
        is_high_priority: bool,
    ) -> Result<(), Status> {
        let now = Utc::now();
        let record = WatchFolderRecord {
            watch_id: Uuid::new_v4().to_string(),
            path: canonical_str.to_string(),
            collection: COLLECTION_PROJECTS.to_string(),
            tenant_id: main_tenant_id.to_string(),
            parent_watch_id: None,
            submodule_path: None,
            git_remote_url: main_record.git_remote_url.clone(),
            remote_hash: main_record.remote_hash.clone(),
            disambiguation_path: main_record.disambiguation_path.clone(),
            is_active: is_high_priority,
            last_activity_at: if is_high_priority { Some(now) } else { None },
            is_paused: false,
            pause_start_time: None,
            is_archived: false,
            last_commit_hash: commit_hash,
            is_git_tracked: true,
            is_worktree: true,
            main_worktree_watch_id: Some(main_record.watch_id.clone()),
            library_mode: None,
            follow_symlinks: main_record.follow_symlinks,
            enabled: true,
            cleanup_on_disable: main_record.cleanup_on_disable,
            created_at: now,
            updated_at: now,
            last_scan: None,
        };
        self.state_manager
            .store_watch_folder(&record)
            .await
            .map_err(|e| {
                error!("Failed to store worktree watch folder: {e}");
                Status::internal(format!("Failed to store worktree watch folder: {e}"))
            })?;
        Ok(())
    }

    /// Find a watch folder entry by tenant_id in the projects collection.
    pub(super) async fn find_watch_folder_by_tenant(
        &self,
        tenant_id: &str,
    ) -> Result<Option<WatchFolderRecord>, Status> {
        self.state_manager
            .get_watch_folder_by_tenant_id(tenant_id, COLLECTION_PROJECTS)
            .await
            .map_err(|e| {
                error!("Database error looking up watch folder by tenant: {e}");
                Status::internal(format!("Database error: {e}"))
            })
    }

    /// Look up worktree metadata (is_worktree, watch_path) for an existing project.
    ///
    /// Queries the watch_folders table for the given path or tenant_id to populate
    /// the `is_worktree` and `watch_path` response fields.
    pub(super) async fn lookup_watch_metadata(
        &self,
        project_id: &str,
        path: &str,
    ) -> WatchMetadata {
        let row: Option<(i32, String)> = sqlx::query_as(
            r#"SELECT is_worktree, path FROM watch_folders
               WHERE collection = ?1
                 AND (path = ?2 OR tenant_id = ?3)
               ORDER BY CASE WHEN path = ?2 THEN 0 ELSE 1 END
               LIMIT 1"#,
        )
        .bind(COLLECTION_PROJECTS)
        .bind(path)
        .bind(project_id)
        .fetch_optional(&self.db_pool)
        .await
        .unwrap_or(None);

        match row {
            Some((is_wt, watch_path)) => WatchMetadata {
                is_worktree: is_wt != 0,
                watch_path: Some(watch_path),
            },
            None => WatchMetadata {
                is_worktree: false,
                watch_path: None,
            },
        }
    }
}

/// Root of the main working tree that a linked worktree belongs to.
///
/// `None` when it cannot be resolved. That covers submodules, whose `.git` is a
/// file too but does not lead to a main working tree.
fn resolve_main_root(worktree: &Path) -> Result<Option<PathBuf>, Status> {
    let git_dir = resolve_git_dir(worktree).ok_or_else(|| {
        debug!(
            path = %worktree.display(),
            "Worktree detected but could not resolve git dir"
        );
        Status::not_found("Worktree git directory not found")
    })?;

    let main_root = find_main_worktree_path(&git_dir);
    if main_root.is_none() {
        debug!(
            path = %worktree.display(),
            "Could not resolve main worktree path"
        );
    }
    Ok(main_root)
}

/// Build the syntactic-canonical UTF-8 string for a worktree path.
///
/// Replaces a former fs-canonicalization + `to_string_lossy()` binding
/// pattern that was a Category A storage-derivation site **and** a
/// §3.2.2 rule-4 violation: the lossy String was persisted into
/// `watch_folders.path` and re-emitted over gRPC. See spec §16 §3.1
/// for the nine normalization rules now applied here.
///
/// The returned value is what is stored in `watch_folders.path` and
/// returned over gRPC as the worktree's watch path.
fn build_worktree_canonical_str(effective_path: &Path) -> Result<String, Status> {
    let input_str = effective_path.to_str().ok_or_else(|| {
        Status::invalid_argument(format!(
            "worktree path is not valid UTF-8: {}",
            effective_path.display()
        ))
    })?;
    let canonical = CanonicalPath::from_user_input(input_str).map_err(|e| {
        Status::invalid_argument(format!(
            "worktree path could not be normalized: {}: {e}",
            effective_path.display()
        ))
    })?;
    Ok(canonical.into_string())
}
