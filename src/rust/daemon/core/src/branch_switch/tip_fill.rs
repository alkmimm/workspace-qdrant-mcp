//! What the trunk's tip has and the index never tagged.
//!
//! A tip's plan looks at the paths the branch is tagged on, plus the paths the
//! move since the last seen tip touched. A path ADDED by a move nobody saw is in
//! neither, so nothing ever brought it in. The last seen tip lived in memory
//! until schema v52: a restart diffed from the local trunk instead, and what had
//! been pulled into the local trunk while the follower had not seen it was lost.
//! Measured 2026-12-16: 109 files of tecsul's `release/platform` (all added
//! between 11-17 and 11-19, right before a fast-forward of the local trunk),
//! 3,452 of bws-engineer's `master`, 14 of backend-api's `main`.
//!
//! The trunk is where it hurts: every branch reads it for the paths it neither
//! holds nor changed, so a hole in the trunk is a hole in every branch that does
//! not hold the path itself, and a worktree created at the tip tags each missing
//! path again instead of inheriting it. So once per process, the trunk's whole
//! tip is compared with what it is tagged on, and what is missing joins the plan.
//! A recorded tip does not spare it: the row says the follower got that far, not
//! that the index was complete when it started.
//!
//! Only the trunk. Another branch is supposed to hold less than its tip: what it
//! shares with the trunk it inherits, untagged.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use crate::allowed_extensions::AllowedExtensions;
use wqm_common::constants::COLLECTION_PROJECTS;

use super::branch_tips::{plan_branch, FollowTarget, TipPlan};
use super::worktree_eligibility::{main_eligibility_gate, worktree_path_eligible};

/// [`plan_branch`] at `target`'s tip from `moved_from`. A recorded tip git no
/// longer has (a force-push then gc, a branch deleted and recreated) fails
/// every plan from it: plan as on a first sighting instead of never again.
/// With `fill`, every eligible path of the tip the branch is not tagged on
/// joins the plan.
fn plan_tip(
    repo_root: &Path,
    target: FollowTarget,
    moved_from: Option<git2::Oid>,
    hashes: &HashMap<String, Vec<String>>,
    fill: Option<&AllowedExtensions>,
) -> Option<TipPlan> {
    let mut plan = plan_branch(repo_root, target.tip, moved_from, hashes).or_else(|| {
        (moved_from != target.first_from)
            .then(|| plan_branch(repo_root, target.tip, target.first_from, hashes))
            .flatten()
    })?;
    if let Some(allowed) = fill {
        let planned: HashSet<String> = plan.reingest.iter().map(|(rel, _)| rel.clone()).collect();
        let skip = |rel: &str| hashes.contains_key(rel) || planned.contains(rel);
        plan.reingest
            .extend(absent_files(repo_root, target.tip, allowed, skip)?);
    }
    Some(plan)
}

/// [`plan_tip`] on the blocking pool (git reads and hashes blobs), handing
/// `hashes` back.
pub(super) async fn plan_off_runtime(
    repo_root: PathBuf,
    target: FollowTarget,
    moved_from: Option<git2::Oid>,
    hashes: HashMap<String, Vec<String>>,
    fill: Option<AllowedExtensions>,
) -> Option<(TipPlan, HashMap<String, Vec<String>>)> {
    tokio::task::spawn_blocking(move || {
        let plan = plan_tip(&repo_root, target, moved_from, &hashes, fill.as_ref())?;
        Some((plan, hashes))
    })
    .await
    .ok()
    .flatten()
}

/// The regular files of `tip` the main scan would index and `skip` does not
/// name, with their bytes. Eligibility comes before the read: most of a large
/// tree is ignored, and its blobs are never loaded. `None` when git cannot
/// answer.
fn absent_files(
    repo_root: &Path,
    tip: git2::Oid,
    allowed: &AllowedExtensions,
    skip: impl Fn(&str) -> bool,
) -> Option<Vec<(String, Vec<u8>)>> {
    let repo = git2::Repository::open(repo_root).ok()?;
    let mut tree = repo.find_commit(tip).ok()?.tree().ok()?;
    let prefix = crate::git::root_prefix(&repo, repo_root);
    if !prefix.is_empty() {
        let sub = tree.get_path(Path::new(&prefix)).ok()?.id();
        tree = repo.find_tree(sub).ok()?;
    }
    let root = repo_root.to_string_lossy();
    let gate = main_eligibility_gate(&root);
    let mut absent: Vec<(String, git2::Oid)> = Vec::new();
    tree.walk(git2::TreeWalkMode::PreOrder, |dir, entry| {
        // A symlink's blob is the path it points at, and a submodule has none.
        if matches!(entry.filemode(), 0o100644 | 0o100755) {
            if let Some(name) = entry.name() {
                let rel = format!("{dir}{name}");
                if !skip(&rel)
                    && worktree_path_eligible(&root, &gate, allowed, COLLECTION_PROJECTS, &rel)
                {
                    absent.push((rel, entry.id()));
                }
            }
        }
        git2::TreeWalkResult::Ok
    })
    .ok()?;
    absent.sort();
    absent
        .into_iter()
        .map(|(rel, oid)| Some((rel, repo.find_blob(oid).ok()?.content().to_vec())))
        .collect()
}

#[cfg(test)]
#[path = "tip_fill_tests.rs"]
mod tests;
