//! The `branch` array every point of one content generation (`base_point`)
//! shares: reads, appends, removals and merges.
//!
//! Split from `update.rs` (2026-12-14) when a tag learned to move in one
//! write: Qdrant 1.20 copies a point out of its indexed segment on every
//! `set_payload`, so a tag moved in two writes costs two copies.

use std::collections::HashMap;

use qdrant_client::qdrant::{Filter, PointId, RetrievedPoint};

use crate::storage::client::StorageClient;
use crate::storage::types::StorageError;

impl StorageClient {
    /// Read the `branch` payload array shared by all points of a `base_point`.
    ///
    /// Layer 2: one physical point per (tenant, path, content), shared across
    /// branches via an array in the `branch` payload field. Tolerates a legacy
    /// scalar `branch` (decoded as a one-element set) for mixed data during the
    /// reembed window. Empty when no point matches.
    ///
    /// `pub` so the full-ingest path can snapshot the shared branch set BEFORE
    /// its upsert overwrites it, then restore the union afterwards (issue #224).
    pub async fn read_branch_set(
        &self,
        collection_name: &str,
        base_point: &str,
    ) -> Result<Vec<String>, StorageError> {
        Ok(self
            .read_branch_set_if_any(collection_name, base_point)
            .await?
            .unwrap_or_default())
    }

    /// Add `branch` to the shared `branch` array of every point under
    /// `base_point`. Returns the number of points sharing the base_point
    /// (0 ⇒ none exist; the caller should fall back to a full ingest).
    /// Idempotent — a no-op if the branch is already present.
    pub async fn add_branch_to_base_point(
        &self,
        collection_name: &str,
        base_point: &str,
        branch: &str,
    ) -> Result<usize, StorageError> {
        use qdrant_client::qdrant::{Condition, Filter};
        let filter = Filter::must([Condition::matches("base_point", base_point.to_string())]);
        let count = self
            .count_points_with_filter(collection_name, filter.clone())
            .await? as usize;
        if count == 0 {
            return Ok(0);
        }
        let mut set = self.read_branch_set(collection_name, base_point).await?;
        if !set.iter().any(|b| b == branch) {
            set.push(branch.to_string());
            let mut payload = std::collections::HashMap::new();
            payload.insert("branch".to_string(), serde_json::json!(set));
            self.set_payload_by_filter(collection_name, filter, payload)
                .await?;
        }
        Ok(count)
    }

    /// Bulk counterpart of [`Self::add_branch_to_base_point`]: add `branch` to
    /// the shared `branch` array of every point under each of `base_points`.
    /// Returns the base_points that have points (the rest have none; the
    /// caller leaves them to a per-file ingest).
    ///
    /// The per-base_point call costs three sequential Qdrant round trips (count,
    /// read and write). Here the reads run concurrently and the writes are grouped by resulting
    /// branch set — base_points that end with the same array share one
    /// filtered `set_payload`, usually one to three per op.
    pub async fn add_branch_to_base_points(
        &self,
        collection_name: &str,
        base_points: &[String],
        branch: &str,
    ) -> Result<Vec<String>, StorageError> {
        use futures::stream::{self, StreamExt, TryStreamExt};

        let reads: Vec<(String, Option<Vec<String>>)> = stream::iter(base_points.iter().cloned())
            .map(|bp| async move {
                let set = self.read_branch_set_if_any(collection_name, &bp).await?;
                Ok::<_, StorageError>((bp, set))
            })
            .buffer_unordered(BRANCH_READ_CONCURRENCY)
            .try_collect()
            .await?;
        let plan = plan_branch_append(reads, branch);
        for (set, group) in &plan.writes {
            self.set_branch_array(collection_name, group, set).await?;
        }
        Ok(plan.with_points)
    }

    /// The `branch` array of `base_point`'s points, or `None` when it has no
    /// point at all (a point without the field reads as an empty array).
    async fn read_branch_set_if_any(
        &self,
        collection_name: &str,
        base_point: &str,
    ) -> Result<Option<Vec<String>>, StorageError> {
        use qdrant_client::qdrant::Condition;
        let filter = Filter::must([Condition::matches("base_point", base_point.to_string())]);
        let points = self
            .scroll_with_filter(collection_name, filter, 1, None)
            .await?;
        let Some(p) = points.into_iter().next() else {
            return Ok(None);
        };
        Ok(Some(branch_array(&p)))
    }

    /// Fetch branch metadata for a bounded list of tracked point UUIDs.
    /// Include the returned base point so callers can verify the mapping.
    pub(crate) async fn read_tracked_branch_sets(
        &self,
        collection_name: &str,
        ids: &[uuid::Uuid],
        tenant_id: Option<&str>,
    ) -> Result<HashMap<uuid::Uuid, (String, Vec<String>)>, StorageError> {
        use qdrant_client::qdrant::{
            point_id, value::Kind, GetPointsBuilder, PayloadIncludeSelector,
        };

        let ids: Vec<PointId> = ids.iter().map(|id| PointId::from(id.to_string())).collect();
        let builder = GetPointsBuilder::new(collection_name, ids)
            .with_payload(PayloadIncludeSelector {
                fields: vec![
                    "base_point".to_string(),
                    "branch".to_string(),
                    "tenant_id".to_string(),
                ],
            })
            .with_vectors(false);
        let response = self
            .retry_operation(|| async {
                self.client
                    .get_points(builder.clone())
                    .await
                    .map_err(|e| StorageError::Point(e.to_string()))
            })
            .await?;
        Ok(response
            .result
            .iter()
            .filter_map(|point| {
                let point_id::PointIdOptions::Uuid(id) =
                    point.id.as_ref()?.point_id_options.as_ref()?
                else {
                    return None;
                };
                let Kind::StringValue(base_point) =
                    point.payload.get("base_point")?.kind.as_ref()?
                else {
                    return None;
                };
                if let Some(expected) = tenant_id {
                    match point.payload.get("tenant_id")?.kind.as_ref()? {
                        Kind::StringValue(actual) if actual == expected => {}
                        _ => return None,
                    }
                }
                Some((
                    uuid::Uuid::parse_str(id).ok()?,
                    (base_point.clone(), branch_array(point)),
                ))
            })
            .collect())
    }

    /// Overwrite the `branch` array of every point under `base_points` with
    /// `set` — one filtered `set_payload` for the whole group.
    async fn set_branch_array(
        &self,
        collection_name: &str,
        base_points: &[String],
        set: &[String],
    ) -> Result<(), StorageError> {
        use qdrant_client::qdrant::Condition;
        let filter = Filter::must([Condition::matches("base_point", base_points.to_vec())]);
        let payload =
            std::collections::HashMap::from([("branch".to_string(), serde_json::json!(set))]);
        self.set_payload_by_filter(collection_name, filter, payload)
            .await
    }

    /// Remove `branches` from the shared `branch` array of every point under
    /// `base_point`, in ONE write (each `set_payload` copies the points out of
    /// an indexed segment). Returns the number of branches REMAINING (0 ⇒ the
    /// points are orphaned and the caller should delete them). No-op if absent.
    pub async fn remove_branches_from_base_point(
        &self,
        collection_name: &str,
        base_point: &str,
        branches: &[String],
    ) -> Result<usize, StorageError> {
        self.edit_branches_on_base_point(collection_name, base_point, branches, &[])
            .await
    }

    /// Take `remove` off and put `add` on the shared `branch` array of every
    /// point under `base_point`, in ONE write: a tag that moves (the trunk
    /// leaving a generation its inheriting branches now hold, see
    /// `strategies::processing::file::inherit`) costs one copy of the points,
    /// not two. Returns the number of branches REMAINING (0 ⇒ the points are
    /// orphaned and the caller should delete them). No write when nothing
    /// changes or no point exists.
    pub async fn edit_branches_on_base_point(
        &self,
        collection_name: &str,
        base_point: &str,
        remove: &[String],
        add: &[String],
    ) -> Result<usize, StorageError> {
        let Some(mut set) = self
            .read_branch_set_if_any(collection_name, base_point)
            .await?
        else {
            return Ok(0);
        };
        if edit_branch_set(&mut set, remove, add) {
            self.set_branch_array(collection_name, &[base_point.to_string()], &set)
                .await?;
        }
        Ok(set.len())
    }

    /// Merge `extra_branches` into the shared `branch` array of a base_point,
    /// preserving whatever is already there.
    ///
    /// Issue #224: a full-ingest upsert (`insert_points_batch` in `store_track`)
    /// overwrites each point's payload — including `branch` — with only the
    /// CURRENT branch. A base_point that OTHER branches had tagged therefore
    /// loses those tags (Qdrant drifts below the `tracked_files` authority, so a
    /// branch-scoped search on the dropped branch silently misses the file). The
    /// full-ingest path snapshots the prior set BEFORE its upsert and calls this
    /// right AFTER to restore the union. Idempotent; no-op when `extra_branches`
    /// are all already present or the base_point has no points.
    pub async fn merge_branches_into_base_point(
        &self,
        collection_name: &str,
        base_point: &str,
        extra_branches: &[String],
    ) -> Result<(), StorageError> {
        use qdrant_client::qdrant::{Condition, Filter};
        if extra_branches.is_empty() {
            return Ok(());
        }
        let mut set = self.read_branch_set(collection_name, base_point).await?;
        if set.is_empty() {
            return Ok(()); // no points under this base_point — nothing to merge onto
        }
        if merge_branch_set(&mut set, extra_branches) {
            let filter = Filter::must([Condition::matches("base_point", base_point.to_string())]);
            let mut payload = std::collections::HashMap::new();
            payload.insert("branch".to_string(), serde_json::json!(set));
            self.set_payload_by_filter(collection_name, filter, payload)
                .await?;
        }
        Ok(())
    }
}

/// Decode the current list and the scalar used by older payloads.
fn branch_array(point: &RetrievedPoint) -> Vec<String> {
    use qdrant_client::qdrant::value::Kind;
    match point.payload.get("branch").and_then(|v| v.kind.as_ref()) {
        Some(Kind::ListValue(list)) => list
            .values
            .iter()
            .filter_map(|v| match v.kind.as_ref() {
                Some(Kind::StringValue(s)) => Some(s.clone()),
                _ => None,
            })
            .collect(),
        Some(Kind::StringValue(s)) => vec![s.clone()],
        _ => Vec::new(),
    }
}

/// Concurrent per-base_point reads of one bulk branch append.
const BRANCH_READ_CONCURRENCY: usize = 8;

/// What a bulk branch append has to write.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct BranchAppendPlan {
    /// Base_points that have points (tagged now, or already carrying the branch).
    pub(crate) with_points: Vec<String>,
    /// Resulting `branch` array → the base_points that must be set to it.
    pub(crate) writes: std::collections::BTreeMap<Vec<String>, Vec<String>>,
}

/// Plan a bulk append of `branch` from each base_point's current set (`None`
/// = no point under it). A base_point already carrying the branch needs no
/// write; the others are grouped by their resulting array so equal arrays
/// share one write. Pure — unit-tested without a live Qdrant.
pub(crate) fn plan_branch_append(
    reads: Vec<(String, Option<Vec<String>>)>,
    branch: &str,
) -> BranchAppendPlan {
    let mut plan = BranchAppendPlan::default();
    for (bp, set) in reads {
        let Some(mut set) = set else { continue };
        if !set.iter().any(|b| b == branch) {
            set.push(branch.to_string());
            plan.writes.entry(set).or_default().push(bp.clone());
        }
        plan.with_points.push(bp);
    }
    plan.with_points.sort();
    for group in plan.writes.values_mut() {
        group.sort();
    }
    plan
}

/// Drop every branch of `remove` from `set`, then append each of `add` when
/// absent. Returns `true` if the set changed. Pure — the rule of
/// [`StorageClient::edit_branches_on_base_point`], tested without Qdrant.
pub(crate) fn edit_branch_set(set: &mut Vec<String>, remove: &[String], add: &[String]) -> bool {
    let before = set.len();
    set.retain(|b| !remove.contains(b));
    let removed = set.len() != before;
    merge_branch_set(set, add) || removed
}

/// Append each of `extra` to `set` when absent, preserving order and skipping
/// duplicates. Returns `true` if anything was newly added. Pure — the union
/// rule for the shared `branch` array, unit-tested without a live Qdrant.
pub(crate) fn merge_branch_set(set: &mut Vec<String>, extra: &[String]) -> bool {
    let mut changed = false;
    for b in extra {
        if !set.iter().any(|x| x == b) {
            set.push(b.clone());
            changed = true;
        }
    }
    changed
}

#[cfg(test)]
mod tests {
    use super::{edit_branch_set, merge_branch_set, plan_branch_append};

    /// One bulk op: base_points with points are reported; those already
    /// carrying the branch need no write; the rest are grouped by the array
    /// they end with, so equal arrays share one write.
    #[test]
    fn branch_bulk_append_groups_writes_by_resulting_set() {
        let reads = vec![
            ("bp-a".to_string(), Some(v(&["main"]))),
            ("bp-b".to_string(), Some(v(&["main"]))),
            ("bp-c".to_string(), Some(v(&["release/platform"]))),
            ("bp-d".to_string(), Some(v(&["main", "agent/x"]))),
            ("bp-gone".to_string(), None),
        ];
        let plan = plan_branch_append(reads, "agent/x");
        assert_eq!(plan.with_points, v(&["bp-a", "bp-b", "bp-c", "bp-d"]));
        assert_eq!(plan.writes.len(), 2, "{plan:?}");
        assert_eq!(plan.writes[&v(&["main", "agent/x"])], v(&["bp-a", "bp-b"]));
        assert_eq!(
            plan.writes[&v(&["release/platform", "agent/x"])],
            v(&["bp-c"])
        );
    }

    /// A point with no `branch` field reads as an empty array: it still has
    /// points and is tagged with the branch alone.
    #[test]
    fn branch_bulk_append_tags_points_without_a_branch_field() {
        let plan = plan_branch_append(vec![("bp".to_string(), Some(vec![]))], "agent/x");
        assert_eq!(plan.with_points, v(&["bp"]));
        assert_eq!(plan.writes[&v(&["agent/x"])], v(&["bp"]));
    }

    fn v(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn merges_new_branches_and_reports_change() {
        // The #224 case: the upsert left only [main]; restore the prior tags.
        let mut set = v(&["main"]);
        let changed = merge_branch_set(&mut set, &v(&["feature-a", "feature-b"]));
        assert!(changed);
        assert_eq!(set, v(&["main", "feature-a", "feature-b"]));
    }

    #[test]
    fn skips_duplicates_and_reports_no_change() {
        let mut set = v(&["main", "feature-a"]);
        let changed = merge_branch_set(&mut set, &v(&["main", "feature-a"]));
        assert!(!changed);
        assert_eq!(set, v(&["main", "feature-a"]));
    }

    #[test]
    fn partial_overlap_adds_only_the_missing() {
        let mut set = v(&["main"]);
        let changed = merge_branch_set(&mut set, &v(&["main", "feature-a"]));
        assert!(changed);
        assert_eq!(set, v(&["main", "feature-a"]));
    }

    #[test]
    fn an_edit_moves_tags_in_one_set() {
        let mut set = v(&["release", "feat"]);
        assert!(edit_branch_set(
            &mut set,
            &v(&["release"]),
            &v(&["wt-a", "feat"])
        ));
        assert_eq!(
            set,
            v(&["feat", "wt-a"]),
            "trunk off, heir on, holder kept once"
        );
        let mut same = v(&["feat"]);
        assert!(!edit_branch_set(&mut same, &v(&["gone"]), &v(&["feat"])));
        let mut emptied = v(&["release"]);
        assert!(edit_branch_set(&mut emptied, &v(&["release"]), &[]));
        assert!(emptied.is_empty());
    }

    #[test]
    fn empty_extra_is_a_noop() {
        let mut set = v(&["main"]);
        assert!(!merge_branch_set(&mut set, &[]));
        assert_eq!(set, v(&["main"]));
    }
}
