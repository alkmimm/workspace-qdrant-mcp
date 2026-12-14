/**
 * Per-branch views of the daemon-owned `tracked_files` authority.
 *
 * One row per content generation of a path, each tagged with the branches
 * holding it (`branches` JSON set). A branch "has" a path when any generation
 * of it carries the branch tag.
 */

import type { Database as DatabaseType } from 'better-sqlite3';

/** SQLite's default bound-parameter ceiling is 999; stay well under it. */
const CHUNK = 400;

/**
 * Which of `relativePaths` the index holds under `branch` (any generation).
 *
 * The trunk fill-in of a branch-scoped read must not supply a path the branch
 * already owns: the branch's own generation is the truth for it even when that
 * generation did not match the query — otherwise a pattern found only in the
 * trunk's older copy surfaces as a hit on the branch. Best-effort: any failure
 * yields an empty set (the caller's git check still applies).
 */
export function getPathsTrackedOnBranch(
  db: DatabaseType | null,
  watchFolderId: string,
  branch: string,
  relativePaths: readonly string[]
): Set<string> {
  const out = new Set<string>();
  if (!db || relativePaths.length === 0) return out;
  const unique = [...new Set(relativePaths)];
  try {
    for (let i = 0; i < unique.length; i += CHUNK) {
      const chunk = unique.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = db
        .prepare(
          `SELECT DISTINCT tf.relative_path FROM tracked_files tf
             WHERE tf.watch_folder_id = ?
               AND tf.relative_path IN (${placeholders})
               AND EXISTS (SELECT 1 FROM json_each(tf.branches) WHERE value = ?)`
        )
        .all(watchFolderId, ...chunk, branch) as Array<{ relative_path: string }>;
      for (const row of rows) out.add(row.relative_path);
    }
  } catch {
    out.clear();
  }
  return out;
}

/** Distinct paths the index holds per branch for one watch folder. */
export interface BranchFileCount {
  branch: string;
  files: number;
}

/**
 * Distinct tracked paths per branch, largest first. This is what the index can
 * serve for each branch — the denominator a coverage report compares against
 * the branch's checkout. Best-effort: any failure yields an empty list.
 */
export function getTrackedFileCountsByBranch(
  db: DatabaseType | null,
  watchFolderId: string
): BranchFileCount[] {
  if (!db) return [];
  try {
    return db
      .prepare(
        `SELECT je.value AS branch, COUNT(DISTINCT tf.relative_path) AS files
           FROM tracked_files tf, json_each(tf.branches) je
          WHERE tf.watch_folder_id = ? AND je.value IS NOT NULL
          GROUP BY je.value
          ORDER BY files DESC, branch ASC`
      )
      .all(watchFolderId) as BranchFileCount[];
  } catch {
    return [];
  }
}

/**
 * The tip the daemon's branch tip follower last saw the queue fully process for
 * `branch` (`branch_tips.indexed_tip`, schema v52), or `null` when none is
 * recorded: the follower does not hold that branch, has not drained it yet, or
 * the daemon predates the table.
 *
 * The trunk fill-in diffs against it. After a fetch the trunk REF already
 * names the new tip while the index still holds the old version of every path
 * the move changed; a branch inheriting one of those paths (it holds no
 * generation of its own) would drop it from every read until the queue caught
 * up, although its copy is exactly the old version the index still serves.
 */
export function getIndexedBranchTip(
  db: DatabaseType | null,
  watchFolderId: string,
  branch: string
): string | null {
  if (!db) return null;
  try {
    const row = db
      .prepare(
        `SELECT indexed_tip FROM branch_tips
          WHERE watch_folder_id = ? AND branch = ? AND indexed_tip IS NOT NULL`
      )
      .get(watchFolderId, branch) as { indexed_tip: string } | undefined;
    return row?.indexed_tip ?? null;
  } catch {
    return null;
  }
}

/** Every distinct path the index holds under `branch` (best-effort: empty on failure). */
export function getTrackedPathsOnBranch(
  db: DatabaseType | null,
  watchFolderId: string,
  branch: string
): Set<string> {
  const out = new Set<string>();
  if (!db) return out;
  try {
    const rows = db
      .prepare(
        `SELECT DISTINCT tf.relative_path FROM tracked_files tf
          WHERE tf.watch_folder_id = ?
            AND EXISTS (SELECT 1 FROM json_each(tf.branches) WHERE value = ?)`
      )
      .all(watchFolderId, branch) as Array<{ relative_path: string }>;
    for (const row of rows) out.add(row.relative_path);
  } catch {
    out.clear();
  }
  return out;
}

/**
 * Per branch, how many distinct paths it holds that `trunk` holds too (any
 * generation of each). A coverage report counts what a branch inherits from
 * the trunk with it, without listing every branch's paths. `null` when the
 * index cannot say: an empty map would read as "no branch holds any trunk
 * path" and count every trunk path as inherited.
 */
export function getTrunkOverlapByBranch(
  db: DatabaseType | null,
  watchFolderId: string,
  trunk: string
): Map<string, number> | null {
  const out = new Map<string, number>();
  if (!db) return null;
  try {
    const rows = db
      .prepare(
        `WITH trunk_paths AS (
           SELECT DISTINCT relative_path FROM tracked_files
            WHERE watch_folder_id = ?
              AND EXISTS (SELECT 1 FROM json_each(branches) WHERE value = ?)
         )
         SELECT je.value AS branch, COUNT(DISTINCT tf.relative_path) AS shared
           FROM tracked_files tf, json_each(tf.branches) je
          WHERE tf.watch_folder_id = ?
            AND tf.relative_path IN (SELECT relative_path FROM trunk_paths)
          GROUP BY je.value`
      )
      .all(watchFolderId, trunk, watchFolderId) as Array<{ branch: string; shared: number }>;
    for (const row of rows) out.set(row.branch, row.shared);
  } catch {
    return null;
  }
  return out;
}
