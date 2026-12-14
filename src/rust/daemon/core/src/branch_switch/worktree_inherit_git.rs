//! What git says about a worktree branch against the trunk, for
//! `worktree_inherit`: the paths the two do not settle on, the worktree's
//! uncommitted ones, and the content hash of each candidate at the pinned
//! trunk tip.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use once_cell::sync::Lazy;
use wqm_common::hashing::compute_bytes_hash;

/// What git says about one worktree branch against the trunk.
pub(super) struct TrunkComparison {
    /// Paths that differ between the pinned trunk tip and the branch tip, or
    /// between the pinned tip and the trunk's ref (a move not indexed yet).
    pub(super) unsettled: HashSet<String>,
    /// Paths with uncommitted changes in the worktree.
    pub(super) dirty: HashSet<String>,
    /// Per settled, clean candidate: the content hash of its blob at the
    /// pinned tip. A path missing here is never inherited nor released.
    pub(super) pinned_hashes: HashMap<String, String>,
}

/// Compare `branch` (checked out at `wt_root`) with the trunk, pinned at the
/// tip the index holds (`indexed`) while git still has it, else at its ref
/// (`ref_tip`) — the same pin and fallback as every fill-in read.
fn compare_with_trunk(
    main_root: &Path,
    trunk: &str,
    branch: &str,
    wt_root: &Path,
    indexed: Option<&str>,
    ref_tip: git2::Oid,
    candidates: &[String],
) -> Option<TrunkComparison> {
    let repo = git2::Repository::open(main_root).ok()?;
    let pinned = indexed
        .and_then(|tip| git2::Oid::from_str(tip).ok())
        .filter(|oid| repo.find_commit(*oid).is_ok())
        .unwrap_or(ref_tip);
    let pinned_str = pinned.to_string();
    let mut unsettled: HashSet<String> =
        (*crate::git::paths_changed_from_commit(main_root, &pinned_str, branch)?).clone();
    // `trunk` resolves to its followed tip, the ref: empty when nothing moved.
    unsettled.extend(
        crate::git::paths_changed_from_commit(main_root, &pinned_str, trunk)?
            .iter()
            .cloned(),
    );
    let dirty = dirty_paths(wt_root)?;
    let tree = repo.find_commit(pinned).ok()?.tree().ok()?;
    let prefix = crate::git::root_prefix(&repo, main_root);
    let mut pinned_hashes = HashMap::new();
    for rel in candidates {
        if unsettled.contains(rel) || dirty.contains(rel) {
            continue;
        }
        let in_repo = if prefix.is_empty() {
            rel.clone()
        } else {
            format!("{prefix}/{rel}")
        };
        let Ok(entry) = tree.get_path(Path::new(&in_repo)) else {
            continue;
        };
        if let Some(hash) = blob_hash(&repo, entry.id()) {
            pinned_hashes.insert(rel.clone(), hash);
        }
    }
    Some(TrunkComparison {
        unsettled,
        dirty,
        pinned_hashes,
    })
}

/// [`compare_with_trunk`] on the blocking pool (git reads and hashes blobs).
pub(super) async fn compare_off_runtime(
    main_root: PathBuf,
    trunk: String,
    branch: String,
    wt_root: PathBuf,
    indexed: Option<String>,
    ref_tip: git2::Oid,
    candidates: Vec<String>,
) -> Option<TrunkComparison> {
    tokio::task::spawn_blocking(move || {
        compare_with_trunk(
            &main_root,
            &trunk,
            &branch,
            &wt_root,
            indexed.as_deref(),
            ref_tip,
            &candidates,
        )
    })
    .await
    .ok()
    .flatten()
}

/// Content hashes per blob id. Agent worktrees off one trunk ask for the same
/// blobs on every reconcile; a blob never changes, so the bound only caps
/// memory.
static BLOB_HASHES: Lazy<Mutex<HashMap<git2::Oid, String>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
const BLOB_HASHES_MAX: usize = 100_000;

/// The index's content hash of blob `oid` (`compute_bytes_hash`, as the
/// follower stores the trunk's generations).
fn blob_hash(repo: &git2::Repository, oid: git2::Oid) -> Option<String> {
    if let Some(hit) = BLOB_HASHES.lock().unwrap().get(&oid) {
        return Some(hit.clone());
    }
    let hash = compute_bytes_hash(repo.find_blob(oid).ok()?.content());
    let mut cache = BLOB_HASHES.lock().unwrap();
    if cache.len() >= BLOB_HASHES_MAX {
        cache.clear();
    }
    cache.insert(oid, hash.clone());
    Some(hash)
}

/// Paths (relative to `wt_root`) with uncommitted changes in the worktree,
/// untracked files included, ignored ones not. `None` when git cannot say.
pub(super) fn dirty_paths(wt_root: &Path) -> Option<HashSet<String>> {
    let repo = git2::Repository::open(wt_root)
        .or_else(|_| git2::Repository::discover(wt_root))
        .ok()?;
    let prefix = crate::git::root_prefix(&repo, wt_root);
    let mut opts = git2::StatusOptions::new();
    opts.include_untracked(true)
        .recurse_untracked_dirs(true)
        .include_ignored(false);
    let statuses = repo.statuses(Some(&mut opts)).ok()?;
    let strip = format!("{prefix}/");
    let mut out = HashSet::new();
    for entry in statuses.iter() {
        if entry.status() == git2::Status::CURRENT {
            continue;
        }
        let Some(path) = entry.path().map(|p| p.replace('\\', "/")) else {
            continue;
        };
        let rel = if prefix.is_empty() {
            Some(path.as_str())
        } else {
            path.strip_prefix(&strip)
        };
        if let Some(rel) = rel {
            out.insert(rel.to_string());
        }
    }
    Some(out)
}
