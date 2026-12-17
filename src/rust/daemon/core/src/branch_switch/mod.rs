//! Branch Switch Protocol (Task 9)
//!
//! Handles branch switch and commit events detected by the git watcher.
//! On branch switch:
//!   1. Uses `diff_tree` to find changed files between old and new commits
//!   2. Enqueues unchanged files as Add ops so the cross-branch dedup fast-path
//!      re-keys their Qdrant points + FTS5 rows onto the new branch (no embed)
//!   3. Enqueues changed files for re-ingestion via the unified queue
//!   4. Updates `last_commit_hash` in `watch_folders`
//!
//! On new commit (same branch):
//!   1. Uses `diff_tree` to find changed files since last known commit
//!   2. Enqueues changed files for update

mod branch_tips;
mod db;
mod handlers;
pub mod indexed_tip;
mod queue;
mod tip_apply;
mod tip_fill;
mod tip_heirs;
mod tip_stage;
mod types;
mod worktree_bulk;
mod worktree_discovery;
mod worktree_eligibility;
mod worktree_inherit;
mod worktree_inherit_git;
mod worktree_membership;
mod worktree_queue_purge;

#[cfg(test)]
mod branch_tips_tests;
#[cfg(test)]
mod library_routing_tests;
#[cfg(test)]
mod membership_tests;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod worktree_bulk_tests;
#[cfg(test)]
mod worktree_fork_divergence_tests;
#[cfg(test)]
mod worktree_inherit_tests;
#[cfg(test)]
mod worktree_queue_purge_tests;
#[cfg(test)]
mod worktree_reconcile_tests;

pub use branch_tips::BranchTipFollower;
pub use handlers::{handle_git_event, reconcile_branch_membership};
pub use types::BranchSwitchStats;
pub use worktree_discovery::{reconcile_worktree_branches, WorktreeDiscovery};
