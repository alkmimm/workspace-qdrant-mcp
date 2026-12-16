//! The MAIN folder's eligibility, applied to files read from a linked
//! worktree or a staged branch tip: every path a worktree branch or a
//! checkout-less branch indexes must pass the same ignore gate and extension
//! allowlist the main folder's scan applies.

use std::path::Path;

use tracing::{debug, warn};

use crate::allowed_extensions::AllowedExtensions;
use crate::git::{canonicalize_host_path, is_leaf_worktree_root, LinkedWorktree};

/// The MAIN folder's eligibility gate (project `.gitignore`/`.wqmignore` cascade
/// + `global.wqmignore`), anchored at the main root.
///
/// Worktree-read items (new-on-branch, divergent) test each candidate as
/// `main_root/rel` so every global rule applies to the rel path exactly as the
/// main scan would — dropping generated / globally-excluded files — WITHOUT the
/// `.claude/worktrees/` self-exclusion a worktree-anchored test would trigger
/// (that rule matches absolute paths and their parents, so anchoring inside the
/// worktree does not save it). Build once per worktree; reuse across candidates.
pub(super) fn main_eligibility_gate(
    main_project_root: &str,
) -> crate::patterns::ignore_gate::IgnoreGate {
    let main_root = Path::new(main_project_root);
    let global = crate::patterns::global_ignore::resolve_global_ignore_path();
    crate::patterns::ignore_gate::IgnoreGate::for_dir(main_root, Some(main_root), global.as_deref())
}

/// Whether `rel` passes the MAIN folder's full eligibility — the ignore `gate`
/// (from [`main_eligibility_gate`]) plus [`AllowedExtensions::is_indexable`] —
/// the exact filter the folder scan applies. Worktree-read items run every
/// candidate through this so a worktree branch never indexes files the main scan
/// omits, and disallowed types are dropped at discovery instead of enqueued only
/// to be skipped at the ingest guard and re-churned every scan.
///
/// `is_indexable`, not `is_allowed`: a library-format document (`.docx`, `.pdf`)
/// is indexed into the project's library, and the queue routes the item there.
/// With `is_allowed` such a file was never eligible here, so worktree branches
/// and branches with no checkout never followed it (bws-engineer `master`, a
/// `.docx` left on a version its tip no longer had, 2026-10-05).
pub(super) fn worktree_path_eligible(
    main_project_root: &str,
    gate: &crate::patterns::ignore_gate::IgnoreGate,
    allowed_extensions: &AllowedExtensions,
    collection: &str,
    rel: &str,
) -> bool {
    let main_root = Path::new(main_project_root);
    !gate.is_ignored_with_ancestors(main_root, &main_root.join(rel))
        && allowed_extensions.is_indexable(rel, collection)
}

/// The worktree's root as the daemon reads it, or `None` when there is nothing
/// to reconcile there: the main tree itself, a tree the daemon cannot read, or
/// a directory that is not a leaf worktree checkout.
pub(super) fn readable_worktree_root(
    wt: &LinkedWorktree,
    main_project_root: &str,
    branch: &str,
) -> Option<String> {
    // Fold the git-recorded path (possibly a `\\wsl.localhost\...` UNC form
    // from a Windows-host `git worktree add`) to the daemon's native view.
    // CATEGORY-B: used only for the process-local `is_dir()`/existence check;
    // never persisted (reads happen from the main tree, not this path).
    let wt_root = canonicalize_host_path(&wt.root.to_string_lossy());

    // Defensive: the main tree is reconciled by its own caller; skip it.
    if wt_root == main_project_root {
        return None;
    }

    // The daemon must be able to read the worktree tree to check per-file
    // existence; if not (e.g. an unfolded UNC path, or a stale admin entry
    // for a removed worktree), there is nothing to reconcile.
    if !Path::new(&wt_root).is_dir() {
        debug!(
            "worktree membership: tree {} for branch '{}' not readable by the daemon; skipping",
            wt_root, branch
        );
        return None;
    }

    // Guard: the root must be a genuine linked-worktree *checkout*, not a
    // stale/malformed admin entry whose `gitdir` resolved to a non-worktree
    // directory. Observed 2026-08-06: an admin entry whose gitdir parent was
    // the `.claude/worktrees` *container* (an ancestor of every sub-worktree)
    // passed both guards above — `is_dir()` is true and it is not the main
    // root — so the walk below enumerated EVERY file of EVERY sub-worktree,
    // enqueuing ~89k phantom "new-on-branch" items (relative paths prefixed
    // with the worktree name, which can never match the main tracked set)
    // under one wrong branch. A real linked worktree always has a `.git`
    // gitlink FILE (`gitdir: <main>/.git/worktrees/<name>`); the container
    // has no `.git`, and a main repo has `.git` as a directory — so
    // `is_leaf_worktree_root` rejects both.
    if !is_leaf_worktree_root(Path::new(&wt_root)) {
        warn!(
            "worktree membership: {} for branch '{}' is not a leaf worktree checkout \
             (no `.git` gitlink file); skipping to avoid a container-wide phantom walk",
            wt_root, branch
        );
        return None;
    }
    Some(wt_root)
}
