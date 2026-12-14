mod branch_changes;
mod branch_detector;
mod branch_lifecycle;
mod checkout_lag;
mod checkouts;
mod diff_tree;
mod reflog;
mod tips;
mod tree_ops;
mod trunk_tip;
mod types;
mod watcher;
mod watcher_types;
mod worktree;

// Re-export from types
pub use types::{detect_git_status, CacheStats, GitError, GitResult, GitStatus};

pub use branch_changes::paths_changed_since_fork;

// Re-export from branch_detector
pub use branch_detector::GitBranchDetector;

// Re-export from branch_lifecycle
pub use branch_lifecycle::{
    BranchEvent, BranchEventHandler, BranchLifecycleConfig, BranchLifecycleDetector,
    BranchLifecycleStats,
};

// Re-export from watcher_types
pub use watcher_types::{GitEvent, GitEventType, GitWatcherError, GitWatcherResult};

// Re-export from watcher
pub use watcher::GitWatcher;

// Re-export from reflog
pub use reflog::{
    parse_reflog_last_entry, parse_reflog_line, read_current_branch, resolve_common_dir,
    resolve_git_dir,
};

// Re-export from diff_tree
pub use diff_tree::{
    diff_tree, modified_paths_head_vs_branch, parse_diff_tree_output, FileChange, FileChangeStatus,
};

// Re-export from tree_ops
pub use tree_ops::{get_blob_hash, ls_tree_submodules};

// Re-export from worktree
pub use worktree::{find_main_worktree_path, list_linked_worktrees, LinkedWorktree};

pub use checkout_lag::{main_checkout_lag, CheckoutLag};

// Re-export from checkouts
pub(crate) use checkouts::{canonicalize_host_path, is_leaf_worktree_root};
pub use checkouts::{head_branch, BranchCheckouts, CheckoutPresence};
pub(crate) use tips::root_prefix;
pub use tips::{
    blob_at_branch_tip, default_branch, paths_changed_between, paths_changed_from_commit,
};
pub(crate) use trunk_tip::followed_trunk_in;
pub use trunk_tip::{followed_trunk, is_followed_trunk, FollowedTrunk};
