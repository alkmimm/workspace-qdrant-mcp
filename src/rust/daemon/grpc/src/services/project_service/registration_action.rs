//! Deciding what a RegisterProject request does
//!
//! Classifies a request (known project, new project, additional clone, linked
//! worktree) into the [`RegistrationAction`] the `registration` module applies.

use std::path::Path;

use tonic::Status;
use tracing::{error, info};

use crate::proto::RegisterProjectRequest;

use wqm_common::constants::COLLECTION_PROJECTS;

use super::worktree::WorktreeResult;
use super::ProjectServiceImpl;

/// Result of determining what action to take for a registration request
pub(super) enum RegistrationAction {
    /// Project exists, session registered under `tenant_id` (high priority)
    ExistingActivated { tenant_id: String },
    /// Project exists, no activation change (normal priority)
    ExistingNoop { tenant_id: String },
    /// Project not found, caller did not request auto-registration
    NotFoundSkipped,
    /// New project enqueued for creation
    NewlyEnqueued { is_high_priority: bool },
    /// Worktree auto-registered (main project exists, worktree path is new)
    WorktreeAutoRegistered { result: WorktreeResult },
}

impl ProjectServiceImpl {
    /// Check if a project exists in watch_folders
    async fn project_exists(&self, project_id: &str) -> Result<bool, Status> {
        let existing: Option<(i32,)> = sqlx::query_as(
            "SELECT 1 FROM watch_folders WHERE tenant_id = ?1 AND collection = ?2 LIMIT 1",
        )
        .bind(project_id)
        .bind(COLLECTION_PROJECTS)
        .fetch_optional(&self.db_pool)
        .await
        .map_err(|e| {
            error!("Database error checking project: {e}");
            Status::internal(format!("Database error: {e}"))
        })?;

        Ok(existing.is_some())
    }

    /// Check whether a specific path already has a watch_folder row.
    ///
    /// Distinct from [`project_exists`], which keys on `tenant_id`: two
    /// independent working copies of the same git remote share a tenant_id but
    /// occupy different paths. This lets the caller tell "the tenant is known"
    /// from "this exact working copy is registered", which is what enables
    /// multi-clone registration. An empty path is treated as not-registered.
    async fn path_has_watch_folder(&self, path: &str) -> Result<bool, Status> {
        if path.is_empty() {
            return Ok(false);
        }
        let existing: Option<(i32,)> = sqlx::query_as(
            "SELECT 1 FROM watch_folders WHERE path = ?1 AND collection = ?2 LIMIT 1",
        )
        .bind(path)
        .bind(COLLECTION_PROJECTS)
        .fetch_optional(&self.db_pool)
        .await
        .map_err(|e| {
            error!("Database error checking watch folder path: {e}");
            Status::internal(format!("Database error: {e}"))
        })?;

        Ok(existing.is_some())
    }

    /// Determine registration action based on project state and request parameters
    pub(super) async fn determine_registration_action(
        &self,
        project_id: &str,
        req: &RegisterProjectRequest,
        is_high_priority: bool,
        effective_path: &Path,
    ) -> Result<RegistrationAction, Status> {
        let project_already_exists = self.project_exists(project_id).await?;

        // Worktree detection runs first regardless of project existence: a
        // request whose path is a linked worktree must register the worktree
        // path as its own watch_folder sharing the main repo's tenant_id.
        // Skipping this when `project_exists(project_id) == true` would mean
        // the worktree path is never tracked separately, even though its files
        // live at a different location on disk.
        //
        // The same worktree registers again on every session start, git hook and
        // unacknowledged heartbeat. A path already in watch_folders keeps its row
        // and is handled as an existing project; only a new one gets a row, and
        // only if the main repo is registered.
        match self
            .try_worktree_auto_register(effective_path, is_high_priority)
            .await?
        {
            result @ WorktreeResult::Registered { .. } => {
                return Ok(RegistrationAction::WorktreeAutoRegistered { result });
            }
            WorktreeResult::AlreadyRegistered { tenant_id: stored } => {
                // Without a git remote the id comes from the path, so a request
                // made from the worktree carries an id that was never registered.
                // The stored row has the id it shares with the main repo.
                let tenant_id: &str = if project_already_exists {
                    project_id
                } else {
                    &stored
                };
                return self
                    .activate_existing_project(tenant_id, req, is_high_priority)
                    .await;
            }
            WorktreeResult::NotApplicable => {}
        }

        if project_already_exists {
            // Multi-clone: the tenant_id is already registered (e.g. by a
            // sibling working copy of the same git remote), but THIS path has
            // no watch_folder row yet. Register the new clone as an additional
            // watch root under the same tenant_id instead of treating it as a
            // no-op re-registration — otherwise the second working copy never
            // gets scanned/indexed and its branches stay invisible.
            //
            // Routing through `enqueue_new_project` reuses the queue-level
            // (Tenant, Add) handler, which keys watch_folders on PATH (INSERT
            // OR IGNORE), scans `payload.project_root`, and rejects true
            // subdirectories via its own guard — so a sibling clone gets its
            // own row while a re-registration of an already-tracked path (the
            // common session-start case) still short-circuits below.
            let path_str = effective_path.to_str().unwrap_or("");
            if req.register_if_new
                && !path_str.is_empty()
                && !self.path_has_watch_folder(path_str).await?
            {
                info!(
                    "Registering additional clone of existing tenant {} at new path {}",
                    project_id, path_str
                );
                return self
                    .enqueue_new_project(project_id, req, is_high_priority)
                    .await;
            }

            self.activate_existing_project(project_id, req, is_high_priority)
                .await
        } else if req.register_if_new {
            self.enqueue_new_project(project_id, req, is_high_priority)
                .await
        } else {
            Ok(RegistrationAction::NotFoundSkipped)
        }
    }

    /// Attach the request's session to a project that is already registered.
    ///
    /// Only a high-priority request activates the project.
    async fn activate_existing_project(
        &self,
        tenant_id: &str,
        req: &RegisterProjectRequest,
        is_high_priority: bool,
    ) -> Result<RegistrationAction, Status> {
        let tenant_id = tenant_id.to_string();
        if !is_high_priority {
            return Ok(RegistrationAction::ExistingNoop { tenant_id });
        }

        // Track this session's liveness (migration v42). `is_active` is
        // the live-session count, so re-registering the same session_id
        // (e.g. the MCP self-repo on every restart) is a no-op, not a leak.
        match self
            .priority_manager
            .register_session(&tenant_id, req.session_id.as_deref().unwrap_or(""))
            .await
        {
            Ok(_) => Ok(RegistrationAction::ExistingActivated { tenant_id }),
            Err(e) => {
                error!("Failed to register session: {e}");
                Err(Status::internal(format!("Failed to register session: {e}")))
            }
        }
    }
}
