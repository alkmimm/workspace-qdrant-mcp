//! The heirs of a trunk move: the branches that read a path through the trunk
//! and take over its current generation as the trunk leaves it.
//!
//! A worktree branch tags nothing it shares with the trunk
//! (`worktree_inherit`); its reads fill those files in from the trunk's
//! generation. When the trunk's tip changes or deletes such a file, the
//! follower's item for it names the branches whose tip still has the
//! generation's exact content and that hold no generation of the path. The
//! processor adds them in the same writes that take the trunk's tag off
//! (`strategies::processing::file::inherit`): inherit before move.
//!
//! Content is compared by blob: each candidate's tip blob is hashed once per
//! blob id (agent worktrees off one trunk share nearly every blob), with the
//! same `compute_bytes_hash` the follower's plan uses for the trunk.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;

use sqlx::SqlitePool;
use tracing::{debug, warn};
use wqm_common::hashing::compute_bytes_hash;

/// SQLite's bound-parameter ceiling is 999; stay well under it.
const CHUNK: usize = 400;

/// One path's inheritance: the trunk generation's content hash and its heirs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Heirs {
    pub(super) hash: String,
    pub(super) branches: Vec<String>,
}

impl Heirs {
    /// The item metadata field the processor reads (`inherit`).
    pub(super) fn to_json(&self) -> serde_json::Value {
        serde_json::json!({ "hash": self.hash, "branches": self.branches })
    }
}

/// The heirs of each of `paths` the trunk holds a generation of
/// (`trunk_hashes`: the content hashes of the generations carrying the
/// trunk's tag, per path). `candidates` are the branches the index serves
/// besides the trunk. Best-effort: anything git or the index cannot answer
/// yields no heir for that path (its branches keep today's behaviour).
pub(super) async fn plan_heirs(
    pool: &SqlitePool,
    watch_id: &str,
    repo_root: &str,
    paths: Vec<String>,
    trunk_hashes: &HashMap<String, Vec<String>>,
    candidates: &[String],
) -> HashMap<String, Heirs> {
    let paths: Vec<String> = paths
        .into_iter()
        .filter(|p| trunk_hashes.get(p).is_some_and(|h| !h.is_empty()))
        .collect();
    if paths.is_empty() || candidates.is_empty() {
        return HashMap::new();
    }
    let holders = match holders_of(pool, watch_id, &paths).await {
        Ok(h) => h,
        Err(e) => {
            warn!("branch tips: heirs of the trunk move: {}", e);
            return HashMap::new();
        }
    };
    let work: Vec<(String, Vec<String>, Vec<String>)> = paths
        .into_iter()
        .filter_map(|path| {
            let held = holders.get(&path);
            let open: Vec<String> = candidates
                .iter()
                .filter(|b| held.is_none_or(|h| !h.contains(*b)))
                .cloned()
                .collect();
            let hashes = trunk_hashes.get(&path)?.clone();
            (!open.is_empty()).then_some((path, open, hashes))
        })
        .collect();
    if work.is_empty() {
        return HashMap::new();
    }
    let root = repo_root.to_string();
    let heirs = tokio::task::spawn_blocking(move || match_tips(Path::new(&root), work))
        .await
        .ok()
        .flatten();
    if heirs.is_none() {
        debug!("branch tips: git could not compare candidate tips for the trunk's heirs");
    }
    heirs.unwrap_or_default()
}

/// Per path, the open candidates whose tip blob hashes to one of the trunk's
/// generations; when they split over several (shadowed debris on the
/// trunk), the generation most of them share.
fn match_tips(
    repo_root: &Path,
    work: Vec<(String, Vec<String>, Vec<String>)>,
) -> Option<HashMap<String, Heirs>> {
    let repo = git2::Repository::open(repo_root).ok()?;
    let prefix = crate::git::root_prefix(&repo, repo_root);
    let in_repo = |rel: &str| {
        if prefix.is_empty() {
            rel.to_string()
        } else {
            format!("{prefix}/{rel}")
        }
    };
    let mut trees: HashMap<String, Option<git2::Tree<'_>>> = HashMap::new();
    let mut blob_hashes: HashMap<git2::Oid, Option<String>> = HashMap::new();
    let mut out = HashMap::new();
    for (path, open, hashes) in work {
        let mut by_hash: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for branch in open {
            let tree = trees
                .entry(branch.clone())
                .or_insert_with(|| tip_tree(&repo, &branch));
            let Some(tree) = tree.as_ref() else { continue };
            let Ok(entry) = tree.get_path(Path::new(&in_repo(&path))) else {
                continue;
            };
            let oid = entry.id();
            let hash = blob_hashes
                .entry(oid)
                .or_insert_with(|| {
                    let blob = repo.find_blob(oid).ok()?;
                    Some(compute_bytes_hash(blob.content()))
                })
                .clone();
            if let Some(hash) = hash.filter(|h| hashes.contains(h)) {
                by_hash.entry(hash).or_default().push(branch);
            }
        }
        if let Some((hash, mut branches)) = by_hash.into_iter().max_by_key(|(_, b)| b.len()) {
            branches.sort();
            out.insert(path, Heirs { hash, branches });
        }
    }
    Some(out)
}

/// The tree at `branch`'s local tip, `None` when git has no such branch.
fn tip_tree<'r>(repo: &'r git2::Repository, branch: &str) -> Option<git2::Tree<'r>> {
    let oid = repo.refname_to_id(&format!("refs/heads/{branch}")).ok()?;
    repo.find_commit(oid).ok()?.tree().ok()
}

/// The branches holding any generation of each of `paths`.
async fn holders_of(
    pool: &SqlitePool,
    watch_id: &str,
    paths: &[String],
) -> Result<HashMap<String, HashSet<String>>, sqlx::Error> {
    let mut out: HashMap<String, HashSet<String>> = HashMap::new();
    for chunk in paths.chunks(CHUNK) {
        let marks = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "SELECT tf.relative_path, je.value FROM tracked_files tf, json_each(tf.branches) je
              WHERE tf.watch_folder_id = ? AND tf.relative_path IN ({marks})"
        );
        let mut query = sqlx::query_as::<_, (String, String)>(&sql).bind(watch_id);
        for path in chunk {
            query = query.bind(path);
        }
        for (path, branch) in query.fetch_all(pool).await? {
            out.entry(path).or_default().insert(branch);
        }
    }
    Ok(out)
}

/// Name `heirs` on a PENDING item: an untag's payload carries no tip, so a
/// later move's untag of the same path is the same queue item, and the queue
/// keeps the first plan's metadata. The later plan's heirs are computed against
/// the newer state and include every earlier heir still valid; the processor
/// revalidates them anyway. Returns whether the item was pending.
pub(super) async fn refresh_pending_heirs(
    pool: &SqlitePool,
    queue_id: &str,
    heirs: &Heirs,
) -> Result<bool, sqlx::Error> {
    let done = sqlx::query(
        "UPDATE unified_queue
            SET metadata = json_set(COALESCE(metadata, '{}'), '$.inherit', json(?1))
          WHERE queue_id = ?2 AND status = 'pending'",
    )
    .bind(heirs.to_json().to_string())
    .bind(queue_id)
    .execute(pool)
    .await?;
    Ok(done.rows_affected() > 0)
}

/// The branches a trunk move may hand generations to: every branch the index
/// serves (tagged or checked out) that git still has, except the trunk.
pub(super) fn heir_candidates(
    trunk: &str,
    tagged: &[String],
    checked_out: &HashSet<String>,
    local: &HashMap<String, git2::Oid>,
) -> Vec<String> {
    let mut out: Vec<String> = tagged
        .iter()
        .chain(checked_out.iter())
        .filter(|b| b.as_str() != trunk && local.contains_key(b.as_str()))
        .cloned()
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    out.sort();
    out
}

#[cfg(test)]
#[path = "tip_heirs_tests.rs"]
mod tests;
