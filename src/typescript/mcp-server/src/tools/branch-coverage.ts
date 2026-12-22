/**
 * Per-branch index coverage: how many files the index holds for each branch,
 * against the files in that branch's tip for every branch with a live
 * checkout (the main folder or a linked worktree).
 *
 * `project_status` used to report only the queue ("325 files, 100%"), which
 * stays at 100% when content is later removed from the index. On
 * emnify-sms-sender (2026-10-03) a reconcile defect had emptied a worktree
 * branch to 102 of its 400 files while the status still read "complete", and
 * an agent could only find out by grepping for files it knew existed.
 *
 * The tip count includes files the daemon never indexes (images, lockfiles),
 * so the ratio is compared with the TRUNK's own ratio, not with 100%.
 *
 * A linked worktree branch tags only what differs from the trunk: every file
 * it shares with the trunk is read through the trunk fill-in (84% of the tags
 * worktree branches held on tecsul, 2026-12-14, were the trunk's own
 * generation). Its coverage is therefore what it holds plus what it inherits:
 * the trunk's paths it neither holds nor changed between the two tips.
 */

import type { BranchFileCount } from '../clients/tracked-files-queries/index.js';
import type { SqliteStateManager } from '../clients/sqlite-state-manager.js';
import {
  countFilesAtBranchTip,
  getPathsChangedBetween,
  listBranchCheckouts,
  type BranchCheckout,
} from '../utils/git-branch-diff.js';
import { getDefaultBranch } from '../utils/git-utils.js';

export interface BranchCoverage {
  branch: string;
  /** Distinct paths the index holds under this branch. */
  indexed_files: number;
  /** Where the branch is checked out, when it is. */
  checkout?: string;
  /** Files in the branch tip (git), for checked-out branches and the trunk. */
  tip_files?: number;
  /** indexed_files / tip_files, rounded to 2 decimals. */
  ratio?: number;
  /** The branch tip has the same file content as the trunk and can use trunk fill-in. */
  inherited_from_trunk?: boolean;
  /** Files effectively readable after unchanged-path trunk fill-in. */
  effective_indexed_files?: number;
  /** effective_indexed_files / tip_files, rounded to 2 decimals. */
  effective_ratio?: number;
}

export interface BranchCoverageReport {
  trunk?: string;
  branches: BranchCoverage[];
  /** One line per checked-out branch whose coverage is far below the trunk's. */
  warnings: string[];
}

/** What the report needs from git (injectable for tests). */
export interface CoverageGit {
  checkouts(): Promise<BranchCheckout[] | null>;
  tipFiles(branch: string): Promise<number | null>;
  /** Whether the branch and trunk have identical tracked file content. */
  matchesTrunk?(trunk: string, branch: string): Promise<boolean | null>;
  /** Paths that differ between the trunk (as indexed) and the branch; `null` if unknown. */
  changedVsTrunk?(trunk: string, branch: string): Promise<ReadonlySet<string> | null>;
}

/** What the report needs from the index to count inherited paths. */
export interface CoverageInheritance {
  /** Every path the index holds under the trunk. */
  trunkPaths: ReadonlySet<string>;
  /** Per branch, the paths it holds that the trunk holds too. */
  overlap: ReadonlyMap<string, number>;
  /** Which of `paths` the index holds under `branch`. */
  heldOf: (branch: string, paths: readonly string[]) => ReadonlySet<string>;
}

/** A branch is flagged below this fraction of the trunk's own ratio. */
const PARTIAL_FRACTION_OF_TRUNK = 0.5;
/** Without a trunk ratio to compare with, flag below this absolute ratio. */
const PARTIAL_ABSOLUTE_RATIO = 0.4;
/** Tips smaller than this are too small for a ratio to mean anything. */
const MIN_TIP_FILES = 20;

export async function computeBranchCoverage(params: {
  counts: readonly BranchFileCount[];
  trunk: string | null;
  git: CoverageGit;
  inheritance?: CoverageInheritance;
}): Promise<BranchCoverageReport> {
  const { counts, trunk, git, inheritance } = params;
  const checkoutOf = new Map<string, string>();
  for (const c of (await git.checkouts()) ?? []) {
    if (c.branch && !checkoutOf.has(c.branch)) checkoutOf.set(c.branch, c.path);
  }

  const indexed = new Map(counts.map((c) => [c.branch, c.files]));
  // Checked-out branches the index has nothing for are the worst case — list them too.
  const names = new Set<string>([...indexed.keys(), ...checkoutOf.keys()]);
  if (trunk) names.add(trunk);

  // Tips only for the trunk and checked-out branches, counted concurrently.
  const branches: BranchCoverage[] = await Promise.all(
    [...names].map(async (branch) => {
      const entry: BranchCoverage = { branch, indexed_files: indexed.get(branch) ?? 0 };
      const checkout = checkoutOf.get(branch);
      if (checkout !== undefined) entry.checkout = checkout;
      if (checkout !== undefined || branch === trunk) {
        const tip = await git.tipFiles(branch);
        if (tip !== null && tip > 0) {
          entry.tip_files = tip;
          entry.ratio = Math.round((entry.indexed_files / tip) * 100) / 100;
        }
      }
      return entry;
    })
  );
  branches.sort((a, b) => b.indexed_files - a.indexed_files || a.branch.localeCompare(b.branch));

  const trunkEntry = branches.find((b) => b.branch === trunk);
  const trunkRatio = trunkEntry?.ratio;
  if (trunk && trunkEntry && inheritance && git.changedVsTrunk) {
    await Promise.all(
      branches.map(async (b) => {
        if (b.branch === trunk || b.checkout === undefined || b.tip_files === undefined) return;
        const changed = await git.changedVsTrunk!(trunk, b.branch);
        if (changed === null) return;
        const inherited = inheritedPaths(b.branch, changed, inheritance);
        if (changed.size === 0) b.inherited_from_trunk = true;
        b.effective_indexed_files = b.indexed_files + inherited;
        b.effective_ratio = Math.round((b.effective_indexed_files / b.tip_files) * 100) / 100;
      })
    );
  } else if (trunk && trunkEntry && git.matchesTrunk) {
    await Promise.all(
      branches.map(async (b) => {
        if (b.branch === trunk || b.checkout === undefined || b.tip_files === undefined) return;
        const matches = await git.matchesTrunk!(trunk, b.branch);
        if (matches !== true) return;
        b.inherited_from_trunk = true;
        b.effective_indexed_files = trunkEntry.indexed_files;
        b.effective_ratio = Math.round((trunkEntry.indexed_files / b.tip_files) * 100) / 100;
      })
    );
  }
  const warnings: string[] = [];
  for (const b of branches) {
    if (b.branch === trunk || b.checkout === undefined) continue;
    if (b.tip_files === undefined || b.ratio === undefined || b.tip_files < MIN_TIP_FILES) continue;
    if (b.inherited_from_trunk) continue;
    const floor =
      trunkRatio !== undefined ? trunkRatio * PARTIAL_FRACTION_OF_TRUNK : PARTIAL_ABSOLUTE_RATIO;
    const ratio = b.effective_ratio ?? b.ratio;
    if (ratio >= floor) continue;
    const held = b.effective_indexed_files ?? b.indexed_files;
    const pct = (r: number): string => `${Math.round(r * 100)}%`;
    warnings.push(
      `Branch '${b.branch}' (checked out at ${b.checkout}): the index holds ${held} of ` +
        `the ${b.tip_files} files in its tip (${pct(ratio)})` +
        (trunkRatio !== undefined ? `, against ${pct(trunkRatio)} on the trunk '${trunk}'` : '') +
        ` — reads scoped to it can miss files; verify absence on disk.`
    );
  }

  const report: BranchCoverageReport = { branches, warnings };
  if (trunk) report.trunk = trunk;
  return report;
}

/**
 * The trunk's paths `branch` reads through the fill-in: those it holds no
 * generation of and that did not change between the two tips.
 */
function inheritedPaths(
  branch: string,
  changed: ReadonlySet<string>,
  inheritance: CoverageInheritance
): number {
  const { trunkPaths, overlap, heldOf } = inheritance;
  const refused = [...changed].filter((p) => trunkPaths.has(p));
  const refusedHeld = refused.length > 0 ? heldOf(branch, refused).size : 0;
  const notHeld = trunkPaths.size - (overlap.get(branch) ?? 0);
  return Math.max(0, notHeld - (refused.length - refusedHeld));
}

/** Computes the coverage report for a tenant, or `null` when it cannot. */
export type BranchCoverageProbe = (tenantId: string) => Promise<BranchCoverageReport | null>;

/** The production probe: index counts from state.db, tips and checkouts from git. */
export async function probeBranchCoverage(
  stateManager: Pick<
    SqliteStateManager,
    | 'getWatchFolderIdByTenantId'
    | 'getProjectById'
    | 'getTrackedFileCountsByBranch'
    | 'getIndexedBranchTip'
    | 'getTrackedPathsOnBranch'
    | 'getTrunkOverlapByBranch'
    | 'getPathsTrackedOnBranch'
  >,
  tenantId: string
): Promise<BranchCoverageReport | null> {
  const watchFolderId = stateManager.getWatchFolderIdByTenantId(tenantId);
  if (!watchFolderId) return null;
  const root = stateManager.getProjectById(tenantId).data?.project_path;
  const counts = stateManager.getTrackedFileCountsByBranch(watchFolderId);
  if (!root) {
    return computeBranchCoverage({
      counts,
      trunk: null,
      git: { checkouts: () => Promise.resolve(null), tipFiles: () => Promise.resolve(null) },
    });
  }
  const trunk = getDefaultBranch(root);
  // The trunk as the index holds it (`branch_tips.indexed_tip`), else its ref.
  const indexedTip = trunk ? stateManager.getIndexedBranchTip(watchFolderId, trunk) : null;
  // Without the overlap nothing inherited can be counted: plain ratios, as before.
  const overlap = trunk ? stateManager.getTrunkOverlapByBranch(watchFolderId, trunk) : null;
  return computeBranchCoverage({
    counts,
    trunk,
    git: {
      checkouts: () => listBranchCheckouts(root),
      tipFiles: (branch) => countFilesAtBranchTip(root, branch),
      changedVsTrunk: (t, branch) => getPathsChangedBetween(root, t, branch, indexedTip),
    },
    ...(trunk && overlap
      ? {
          inheritance: {
            trunkPaths: stateManager.getTrackedPathsOnBranch(watchFolderId, trunk),
            overlap,
            heldOf: (branch, paths) =>
              stateManager.getPathsTrackedOnBranch(watchFolderId, branch, paths),
          },
        }
      : {}),
  });
}

/**
 * Attach the index's per-branch coverage to a `list_branches` response. The
 * registry lists the branches someone registered; a branch the daemon indexed
 * through a worktree was invisible there (it showed only the primary).
 * Best-effort: without a tenant or a probe the response is returned as is.
 */
export async function withIndexCoverage(
  result: unknown,
  probe: BranchCoverageProbe | undefined,
  tenantHint?: string
): Promise<unknown> {
  const value: unknown = await result;
  if (!probe || !value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  const responseId = record['projectId'];
  const tenantId = tenantHint ?? (typeof responseId === 'string' ? responseId : undefined);
  if (!tenantId) return value;
  let report: BranchCoverageReport | null = null;
  try {
    report = await probe(tenantId);
  } catch {
    report = null;
  }
  if (!report) return value;
  return {
    ...record,
    index_coverage: { trunk: report.trunk, branches: report.branches },
    ...(report.warnings.length > 0 ? { coverage_warnings: report.warnings } : {}),
  };
}

/**
 * The response shape: the trunk and every checked-out branch in full, the
 * branches the index holds without a checkout reduced to a count (a
 * many-branch repo would otherwise ship dozens of entries on every status).
 */
export function coverageResponseFields(report: BranchCoverageReport | null | undefined): {
  index_coverage?: { trunk?: string; branches: BranchCoverage[]; other_indexed_branches: number };
  coverage_warnings?: string[];
} {
  if (!report) return {};
  const live = report.branches.filter((b) => b.checkout !== undefined || b.branch === report.trunk);
  const coverage: { trunk?: string; branches: BranchCoverage[]; other_indexed_branches: number } = {
    branches: live,
    other_indexed_branches: report.branches.length - live.length,
  };
  if (report.trunk) coverage.trunk = report.trunk;
  return {
    index_coverage: coverage,
    ...(report.warnings.length > 0 ? { coverage_warnings: report.warnings } : {}),
  };
}
