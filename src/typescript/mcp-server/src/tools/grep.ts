/**
 * Grep tool implementation for FTS5-based code search
 *
 * Provides exact substring and regex search across indexed code files with:
 * - Pattern matching (exact or regex)
 * - Path glob filtering (e.g., "**\/*.rs")
 * - Context lines before/after matches
 * - Tenant/branch scoping
 *
 * Uses daemon's TextSearchService via gRPC.
 */

import { randomUUID } from 'node:crypto';
import { matchesPathExclude } from '../utils/path-glob.js';
import { globTargetsWorktrees, isForeignWorktreePath } from './search-path-filters.js';
import { getWorktreeContext } from '../utils/request-context.js';
import { shapeGrepMatches, type GrepShapingOptions } from './grep-shaping.js';
import type { DaemonClient } from '../clients/daemon-client.js';
import type { ProjectDetector } from '../utils/project-detector.js';
import type { TextSearchMatch, TextSearchResponse } from '../clients/grpc-types.js';
import type { SqliteStateManager } from '../clients/sqlite-state-manager.js';
import type { SearchDbReader } from '../clients/search-db-reader.js';
import { finishToolEvent, logSearchEvent } from '../clients/search-event-queries.js';
import { effectivenessTracker } from '../clients/effectiveness-signals.js';
import { int64ToNumber } from '../clients/daemon-client/system-methods.js';
import { SERVER_VERSION as MCP_SERVER_VERSION } from '../server-types.js';
import {
  collapseBranchSet,
  concreteBranchFilter,
  mergeFallbackByMissingPath,
  normalizeBranchList,
  resolveEffectiveBranch,
  resolveFallbackBranch,
  resolveProjectIdentity,
} from './branch-scope.js';
import {
  createFallbackGuard,
  guardWidened,
  withheldNote,
  type FallbackGuard,
} from './fallback-guard.js';
import {
  diagnoseEmptyResult,
  EMPTY_DIAGNOSIS_PROBE_LIMIT,
  indexLagCaveat,
  type CaseProbeResult,
} from './empty-diagnosis.js';
import { whitespaceSensitivityHint } from './exact-hints.js';
import { lookupTestFlags } from './test-flag.js';
import { fetchIndexingProgress } from './search-helpers.js';
import { fetchReadWarnings, type IndexStaleWarning } from './index-staleness.js';
import type { CheckoutStaleWarning } from './checkout-staleness.js';
import { worktreeReadNote } from './worktree-note.js';
import { projectEcho, type ProjectEcho, type ProjectSource } from './project-echo.js';
import { truncateChars } from '../utils/truncate.js';

/**
 * Conservative proxy for the size of the files that contain a grep match.
 * Used to compute `bytes_in` for token-economy instrumentation when the
 * daemon has not yet been extended to report per-match file sizes.
 *
 * Spec `docs/specs/20-token-economy-instrumentation.md` §3.2 calls for
 * "sum of file sizes for each unique `file_path`, capped at FILE_PROBE_CAP".
 * The daemon now reports `file_size` per match (search.db v7+); when it
 * is present we use the real number. For rows ingested before v7 — or
 * for matches where stat() failed on the grep-searcher delegate path —
 * we fall back to this conservative per-unique-file proxy.
 */
export const GREP_BYTES_IN_PER_FILE_PROXY = 8192;

/**
 * Pure helper: compute `bytes_out` / `bytes_in` for a grep response.
 *
 * - `bytes_out` is the on-the-wire content cost the agent actually paid
 *   (sum of match content + context lines).
 * - `bytes_in` is what the agent would have paid to load each
 *   referenced file without the tool. When the daemon reports
 *   `file_size` for a match, that real number contributes to the sum;
 *   otherwise the per-unique-file proxy kicks in for that file. The
 *   result is always floored at `bytes_out` — we never claim savings
 *   for content we actually shipped.
 */
export function computeGrepEconomy(matches: GrepMatch[]): {
  bytesOut: number;
  bytesIn: number;
} {
  let bytesOut = 0;
  // Per-file size map: real bytes when known, proxy otherwise. We dedup
  // by `m.file` so the same file appearing in N matches contributes its
  // size exactly once.
  const perFile = new Map<string, number>();
  for (const m of matches) {
    bytesOut += m.content.length;
    for (const line of m.context_before) bytesOut += line.length;
    for (const line of m.context_after) bytesOut += line.length;
    if (!perFile.has(m.file)) {
      perFile.set(
        m.file,
        m.file_size !== undefined && m.file_size > 0 ? m.file_size : GREP_BYTES_IN_PER_FILE_PROXY
      );
    } else if (m.file_size !== undefined && m.file_size > 0) {
      // Later occurrence of the same file carries a real size — prefer
      // it over an earlier proxy fallback. (In practice every match
      // from the same file carries the same `file_size`, but the
      // promotion is cheap and makes the helper order-independent.)
      perFile.set(m.file, m.file_size);
    }
  }
  let perFileSum = 0;
  for (const size of perFile.values()) perFileSum += size;
  const bytesIn = Math.max(bytesOut, perFileSum);
  return { bytesOut, bytesIn };
}

// Response shaping (per-line cap + byte budget) lives in grep-shaping.ts —
// re-exported here so existing consumers/tests keep their import path.
export {
  shapeGrepMatches,
  DEFAULT_GREP_MAX_BYTES_PER_LINE,
  type GrepShapingOptions,
  type ShapedGrepMatches,
} from './grep-shaping.js';

export interface GrepOptions {
  pattern: string;
  regex?: boolean;
  caseSensitive?: boolean;
  pathGlob?: string;
  pathExclude?: string;
  scope?: 'project' | 'all';
  contextLines?: number;
  maxResults?: number;
  /** Return ONLY the match count — no `matches` array, no context lines.
   *
   *  Field feedback (DOC-V2, 2026-08-13): a caller wanting the SIZE of a
   *  surface (`GoRoute\(` → 172 matches) had to fetch match bodies it would
   *  immediately discard, then read the count out of truncation metadata. The
   *  daemon still scans the same rows; what this removes is the response cost,
   *  which is what the caller actually pays. The builder also raises the
   *  default page cap when this is set, so the reported count is the exact
   *  deduped total rather than a truncation upper bound. */
  countOnly?: boolean;
  /** Pagination offset into the deduped match list (default 0). Stable:
   *  the daemon orders matches deterministically (file, then line), so the
   *  window `[offset, offset + maxResults)` never skips or duplicates across
   *  calls with the same pattern/filters. When more matches remain the
   *  response sets `next_offset` — pass it back here for the next page. */
  offset?: number;
  branch?: string;
  projectId?: string;
  /** Per-line cap (chars) on match content and each context line. Longer
   *  lines are truncated with a `…[+N chars]` marker. Defaults to
   *  {@link DEFAULT_GREP_MAX_BYTES_PER_LINE}; 0 disables. */
  maxBytesPerLine?: number;
  /** Global cap (chars) on the summed match bodies of the response; trailing
   *  matches beyond it are dropped (>=1 kept) and reported via
   *  `budget_truncated`. Defaults to the search tool's response budget
   *  ({@link DEFAULT_MAX_RESPONSE_BYTES}); 0 disables. */
  maxResponseBytes?: number;
}

export interface GrepMatch {
  file: string;
  line: number;
  content: string;
  context_before: string[];
  context_after: string[];
  /**
   * File size in bytes, when the daemon reported it (search.db v7+).
   * `undefined` falls back to the per-file proxy. Spec
   * docs/specs/20-token-economy-instrumentation.md §3.2.
   */
  file_size?: number;
  /**
   * Present (always `true`) when the daemon classified this match's file as a
   * TEST file (`tracked_files.is_test` — same classifier behind the search
   * tool's is_test flag). Best-effort, project scope only; absent means
   * "not a test, or unknown" — never false.
   */
  is_test?: boolean;
  /**
   * Branch(es) this match is indexed under, COLLAPSED for signal (see
   * {@link collapseGrepBranchField}). The daemon returns the full
   * `file_metadata.branches` mirror — for a many-branch repo that is a 60-name,
   * ~1.5 KB comma list repeated on every hit, which drowns the content the
   * caller actually wants (field feedback 2026-08-10). So:
   *   - On a concrete-branch grep (the default: your current branch), a hit that
   *     carries the queried branch is trivially on it — the field just repeats
   *     the query, so it is OMITTED entirely.
   *   - A hit that does NOT carry the queried branch (came from the base/fallback
   *     branch, or an auto-widen across all branches) keeps `branch` as signal.
   *   - When the branch set is small (<= BRANCH_SMALL_SET_MAX) the comma list is
   *     shown verbatim — that IS the disambiguation payload of a `branch:"*"`
   *     sweep (which paths are branch-exclusive).
   *   - When it fans out wider, `branch` collapses to `"*"` and `branch_count`
   *     carries the real number — "shared across N branches, not branch-specific"
   *     without the dump.
   */
  branch?: string;
  /**
   * Number of branches this match is indexed under, present ONLY when the set
   * was too wide to list and `branch` collapsed to `"*"` (see the `branch`
   * doc above). Absent when `branch` carries the concrete name(s) or was omitted.
   */
  branch_count?: number;
}

export interface GrepResponse {
  success: boolean;
  /** Absent ONLY under `countOnly`, where the caller asked for the size of the
   *  surface rather than the surface. Deliberately absent instead of `[]`: an
   *  empty array is indistinguishable from "no matches", which is the one
   *  reading a count-only response must never produce. */
  matches?: GrepMatch[];
  total_matches: number;
  truncated: boolean;
  latency_ms: number;
  message?: string;
  /** The project the grep ran against (project scope): tenant id, registered
   *  path, and how it was resolved (`cwd` | `sticky-cwd` | `projectId`). */
  project_id?: string;
  project_path?: string;
  project_source?: ProjectSource;
  /** Attached only when the response byte budget dropped trailing matches:
   *  `dropped` is how many were cut (the kept set always has >=1). Narrow
   *  with pathGlob, lower contextLines, or raise `maxResponseBytes` — or
   *  continue from `next_offset`. */
  budget_truncated?: { dropped: number };
  /** Present when matches remain beyond this page (window end, daemon cap,
   *  or budget drop): pass it back as `offset` — with the same pattern and
   *  filters — to fetch the next page starting at the first unreturned
   *  match. Absent when the page reached the end of the match list. */
  next_offset?: number;
  /** Attached only when the project's oldest queued change has waited past
   *  the stale threshold: matches may miss recent changes, tell the user. */
  index_stale?: IndexStaleWarning;
  /** Attached only when the project's main checkout of its trunk trails
   *  origin: matches on the trunk (and its fill-in) reflect that old code. */
  checkout_stale?: CheckoutStaleWarning;
}

/** Build the text search request object for the daemon. */
/** Deepest refetch when filling a window — the daemon's own result ceiling. */
const GREP_REFILL_MAX_DEPTH = 10_000;
/** Refetch rounds before settling for a short page (depth ×4 per round). */
const GREP_REFILL_MAX_ROUNDS = 6;

/** Everything a grep window fetch needs except the depth. */
interface GrepWindowQuery {
  pattern: string;
  regex: boolean;
  caseSensitive: boolean;
  contextLines: number;
  tenantId: string | undefined;
  branch: string | undefined;
  fallbackBranch: string | undefined;
  /** Which fallback rows may fill in (see `fallback-guard`); absent = none in play. */
  fallbackGuard?: FallbackGuard | undefined;
  pathGlob: string | undefined;
  pathExclude: string | undefined;
}

/** The merged, filtered, deduped rows of one window fetch. */
interface GrepWindow {
  /** Responses actually used: scoped first, then the fallback when merged. */
  responses: TextSearchResponse[];
  /** The scoped response's distinct, post-exclude total for its branch scope. */
  scopedTotal: number;
  matches: GrepMatch[];
  /** Rows the LOCAL filter removed — counted by `scopedTotal`, never served. */
  droppedLocally: number;
}

function buildGrepRequest(
  pattern: string,
  regex: boolean,
  caseSensitive: boolean,
  contextLines: number,
  maxResults: number,
  tenantId: string | undefined,
  branch: string | undefined,
  pathGlob: string | undefined,
  pathExclude?: string
): {
  pattern: string;
  regex: boolean;
  case_sensitive: boolean;
  context_lines: number;
  max_results: number;
  tenant_id?: string;
  branch?: string;
  path_glob?: string;
  path_exclude?: string;
} {
  const request: {
    pattern: string;
    regex: boolean;
    case_sensitive: boolean;
    context_lines: number;
    max_results: number;
    tenant_id?: string;
    branch?: string;
    path_glob?: string;
    path_exclude?: string;
  } = {
    pattern,
    regex,
    case_sensitive: caseSensitive,
    context_lines: contextLines,
    max_results: maxResults,
  };
  if (tenantId) request.tenant_id = tenantId;
  // `branch: "*"` is the documented "any branch" opt-out. The daemon FTS
  // query builder would otherwise filter `fm.branch = '*'` literally and
  // match nothing; drop the filter so "*" searches every branch for the
  // tenant (mirrors search-exact.ts / search-filters.ts).
  const concreteBranch = concreteBranchFilter(branch);
  if (concreteBranch) request.branch = concreteBranch;
  if (pathGlob) request.path_glob = pathGlob;
  // Applied by the daemon BEFORE its result cap — filtering only after the cap
  // let excluded paths fill the page (measured: an empty page, truncated:true,
  // no continuation, total 2021 for 13 real hits).
  if (pathExclude) request.path_exclude = pathExclude;
  return request;
}

/**
 * Collapse duplicate matches that point at the same (file, line).
 *
 * The daemon FTS branch filter matches EVERY generation whose
 * `file_metadata.branches` contains the queried branch. Under Layer 2 a path has
 * one content-row per (path, file_hash), and `file_metadata.branches` is meant
 * to MIRROR the `tracked_files` authority (1:1 by `file_id`) — one generation
 * per branch. When the mirror drifted WIDER than the authority (a base_point-
 * keyed bulk re-key stamped a branch onto sibling clones'/worktrees' generations
 * that shared the base_point), a branch-scoped query returned several stale
 * content generations of the SAME file — inflating `total_matches` and letting
 * an agent "confirm" an already-fixed bug from a stale generation. That mirror
 * drift is now fixed daemon-side: `file_metadata` is tagged by `file_id`, and a
 * startup sweep + idle exact-mirror re-key `file_metadata.branches` back to the
 * authority (`search_db::branch_mirror`). This dedupe stays as a belt-and-
 * suspenders — it collapses identical `file:line:content` rows (e.g. a
 * `branch:"*"` sweep that legitimately returns one path under several branches,
 * or the transient window before a reconcile runs) so the agent sees each real
 * hit once. Divergent-content generations no longer leak once the mirror is in
 * sync, since only the current generation carries the queried branch.
 */
export function dedupGrepMatches(matches: GrepMatch[]): GrepMatch[] {
  const seen = new Set<string>();
  const out: GrepMatch[] = [];
  const keySep = '\0';
  for (const m of matches) {
    const key = `${m.file}${keySep}${m.line}${keySep}${m.content}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(m);
  }
  return out;
}

/**
 * Drop grep matches whose file path matches the `pathExclude` glob — the hard
 * per-call exclude. The daemon now applies the same exclude BEFORE its result
 * cap (`TextSearchRequest.path_exclude`, same semantics, pinned by the shared
 * table `assets/path_exclude_parity.json`), so for pathExclude this pass is a
 * belt-and-braces no-op; what it still decides on its own is the caller-aware
 * foreign-worktree drop below. Floats like the include filter, so
 * `old_project/**` silences that tree at the repo root and any nested depth.
 *
 * Also drops, for a main-tenant caller, any match under another worktree's
 * `.claude/worktrees/` subtree (see {@link isWorktreeSubtreePath}) — a
 * leaked/stale path that points into the wrong checkout (field feedback
 * 2026-08-10, DOC-V2); skipped when the caller itself works inside a worktree.
 */
export function filterGrepMatchesByExclude(
  matches: GrepMatch[],
  pathExclude: string | undefined,
  includeGlob?: string
): GrepMatch[] {
  // An include glob that explicitly targets the worktree subtree is consent to
  // see those paths — without this, the default drop cancelled the include and
  // the call deterministically returned zero (parity with the search lanes).
  const dropForeignWorktrees = !globTargetsWorktrees(includeGlob);
  // Name-aware, like the search lanes: a caller inside worktree A keeps A's
  // own paths but still must not see worktree B's (sibling /batch agents).
  const callerWorktree = getWorktreeContext()?.name;
  if (!pathExclude && !dropForeignWorktrees) return matches;
  return matches.filter((m) => {
    if (dropForeignWorktrees && isForeignWorktreePath(m.file, callerWorktree)) return false;
    return pathExclude ? !matchesPathExclude(m.file, pathExclude) : true;
  });
}

/** Map daemon TextSearchMatch array to GrepMatch array. */
export function mapGrepMatches(matches: TextSearchMatch[]): GrepMatch[] {
  return matches.map((m: TextSearchMatch) => {
    const out: GrepMatch = {
      file: m.file_path,
      line: m.line_number,
      content: m.content,
      context_before: m.context_before ?? [],
      context_after: m.context_after ?? [],
    };
    // Carry file_size through when the daemon reported it (spec 20
    // §3.2 file-size probe). The proto field is int64, and the client
    // loads protos with `longs: String` — so at runtime this is a
    // STRING and MUST be coerced before any arithmetic: summing string
    // sizes concatenates digits, and the resulting "sum" overflows i64
    // on the write path where gRPC clamps it to i64::MAX, which in turn
    // blows up SUM(bytes_in) in the token_savings view. Skip 0 —
    // proto3 defaults non-optional int64 fields to 0, and an unset
    // optional decodes to undefined (coerced to the 0 fallback).
    const fileSize = int64ToNumber(m.file_size);
    if (fileSize > 0) out.file_size = fileSize;
    // Carry the daemon's branch through so a branch:"*" sweep can tell apart
    // the same path indexed under different branches (which otherwise reads as
    // an unexplained duplicate). Skip empty strings — absence means "unknown".
    if (m.branch) out.branch = m.branch;
    return out;
  });
}

/**
 * Collapse the per-match `branch` field so it carries signal, not noise — a thin
 * adapter over the shared {@link collapseBranchSet} (grep matches carry `branch`
 * as a top-level string, not inside a metadata record). The daemon returns the
 * FULL `file_metadata.branches` mirror comma-joined; on a many-branch repo that
 * is a ~60-name dump on EVERY hit that drove agents back to native grep (field
 * feedback 2026-08-10). See the {@link GrepMatch.branch} doc for the rules.
 *
 * Mutates and returns `matches`. `queriedBranch` is the concrete branch the grep
 * was scoped to (`concreteBranchFilter(effectiveBranch)`), or `undefined` for a
 * cross-branch sweep (`branch:"*"`) — where nothing is redundant, so nothing is
 * dropped.
 */
export function collapseGrepBranchField(
  matches: GrepMatch[],
  queriedBranch: string | undefined
): GrepMatch[] {
  for (const m of matches) {
    if (m.branch === undefined) continue;
    const collapsed = collapseBranchSet(normalizeBranchList(m.branch), queriedBranch);
    if (collapsed.branch === undefined) {
      delete m.branch;
      delete m.branch_count;
      continue;
    }
    m.branch = collapsed.branch;
    if (collapsed.branch_count !== undefined) m.branch_count = collapsed.branch_count;
    else delete m.branch_count;
  }
  return matches;
}

function branchWideningMessage(branch: string): string {
  return (
    'No matches on branch "' +
    branch +
    '" — widened to all branches automatically; the results may be from another ' +
    'indexed branch (a file unchanged on your branch stays indexed under the branch ' +
    'it was last modified on). Pass branch:"*" to make this explicit, or an indexed ' +
    'branch name to scope.'
  );
}

function grepScopeOptInHint(pattern: string, staleness: string): string {
  return (
    `No matches for "${pattern}" in the current project — the pattern may be genuinely absent. ` +
    `${staleness} If it is truly absent here, it may live in another indexed repository — pass ` +
    'scope:"all" to search across every repository (opt-in; this crosses project boundaries). ' +
    'For a concept rather than a literal, use the `search` tool (semantic); otherwise broaden ' +
    'the pattern or drop any pathGlob filter.'
  );
}

/**
 * Guard against the truncated-alternation absence trap (field feedback
 * 2026-07-15): a regex like `a|b|c|d` under `truncated:true` (or a budget
 * drop) splits the visible page among the branches, so a branch with zero
 * hits ON THIS PAGE may still match in the unreturned tail — an agent read
 * such a page and published "term X has zero references", twice wrong.
 * Returns the warning to append when the pattern is a regex containing
 * alternation AND part of the match set is hidden; `undefined` otherwise.
 */
export function alternationTruncationHint(
  regex: boolean,
  pattern: string,
  hiddenTail: boolean
): string | undefined {
  if (!regex || !hiddenTail || !pattern.includes('|')) return undefined;
  return (
    'Pattern contains alternation (|) and the match set is TRUNCATED: this page does NOT ' +
    'guarantee coverage of every branch — a term with zero hits here may still match in the ' +
    'unreturned tail, so do NOT use this result to conclude a term is absent. To prove absence, ' +
    'page through next_offset to the end, or re-run each term ALONE (one term per query).'
  );
}

function grepEmptyRecoveryHint(pattern: string): string {
  return (
    `No matches for "${pattern}" in any indexed project. ` +
    'If you are looking for a concept rather than a literal string, use the `search` tool ' +
    '(semantic); otherwise broaden the pattern, drop any pathGlob filter, or check the spelling. ' +
    'Retrying the same pattern verbatim will return the same empty result.'
  );
}

/** Build an empty failure GrepResponse. */
function grepError(message: string, latency_ms: number): GrepResponse {
  return { success: false, matches: [], total_matches: 0, truncated: false, latency_ms, message };
}

/**
 * Grep tool for FTS5-based code search
 */
export class GrepTool {
  private readonly daemonClient: DaemonClient;
  private readonly projectDetector: ProjectDetector;
  private readonly stateManager: SqliteStateManager | undefined;
  private readonly searchDbReader: SearchDbReader | undefined;

  constructor(
    daemonClient: DaemonClient,
    projectDetector: ProjectDetector,
    stateManager?: SqliteStateManager,
    searchDbReader?: SearchDbReader
  ) {
    this.daemonClient = daemonClient;
    this.projectDetector = projectDetector;
    this.stateManager = stateManager;
    this.searchDbReader = searchDbReader;
  }

  /**
   * Search code using FTS5 trigram index
   */
  async grep(options: GrepOptions): Promise<GrepResponse> {
    const {
      pattern,
      regex = false,
      caseSensitive = true,
      pathGlob,
      pathExclude,
      scope = 'project',
      contextLines = 0,
      maxResults = 1000,
      offset = 0,
      branch,
      projectId,
      maxBytesPerLine,
      maxResponseBytes,
    } = options;
    const pageOffset = Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;
    const shaping: GrepShapingOptions = {
      maxBytesPerLine,
      maxResponseBytes,
      countOnly: options.countOnly,
    };

    if (!pattern) return grepError('Search pattern is required', 0);

    const startTime = Date.now();
    const eventId = randomUUID();

    let tenantId: string | undefined;
    let projectPath: string | undefined;
    if (scope === 'project') {
      const identity = await resolveProjectIdentity(
        this.projectDetector,
        projectId,
        true,
        this.stateManager
      );
      tenantId = identity.projectId;
      projectPath = identity.projectPath;
      if (!tenantId) {
        // Log a quick event so the rejection still shows up in
        // followup / escalation analyses even though we never reach
        // the daemon.
        this.logGrepStart(eventId, options, undefined, undefined);
        finishToolEvent(this.daemonClient, eventId, {
          resultCount: 0,
          latencyMs: Date.now() - startTime,
          bytesIn: 0,
          bytesOut: 0,
          toolVersion: MCP_SERVER_VERSION,
          outcome: 'unresolved_tenant',
        });
        return grepError(
          identity.problem ??
            'Could not detect the project. Pass `cwd` (to auto-detect the project) or `projectId`, or use scope "all".',
          Date.now() - startTime
        );
      }
    }

    const effectiveBranch = resolveEffectiveBranch({
      explicitBranch: branch,
      scope,
      projectId: tenantId,
      projectPath,
    });

    const concreteEffective = concreteBranchFilter(effectiveBranch);
    const watchFolderId =
      tenantId && this.stateManager ? this.stateManager.getWatchFolderIdByTenantId(tenantId) : null;
    const baseBranch =
      watchFolderId && concreteEffective
        ? this.stateManager?.getBaseBranch(watchFolderId, concreteEffective)
        : null;
    const fallbackBranch = resolveFallbackBranch({ effectiveBranch, baseBranch });
    const fallbackGuard = createFallbackGuard({
      stateManager: this.stateManager,
      watchFolderId,
      projectRoot: projectPath,
      branch: concreteEffective,
      fallbackBranch,
    });

    this.logGrepStart(eventId, options, tenantId, effectiveBranch);

    return this.executeSearch(
      pattern,
      regex,
      caseSensitive,
      contextLines,
      maxResults,
      pageOffset,
      tenantId,
      effectiveBranch,
      pathGlob,
      pathExclude,
      startTime,
      eventId,
      shaping,
      fallbackBranch,
      // Read-side project echo, computed here where the explicit projectId and
      // the registered path are in scope; executeSearch only knows the tenant.
      //
      // A cross-project sweep gets NO echo rather than `unresolved`. Nothing
      // failed to resolve there — the caller asked to span every project on
      // purpose, and labelling that a failure would be the same kind of
      // misleading signal this echo exists to prevent (#384).
      scope === 'all' ? {} : projectEcho({ projectId: tenantId, projectPath }, projectId),
      fallbackGuard
    );
  }

  /** Log the pre-execution event for a grep call. */
  private logGrepStart(
    eventId: string,
    options: GrepOptions,
    tenantId: string | undefined,
    branch: string | undefined
  ): void {
    const { pattern, maxResults = 1000 } = options;
    // Cap the queryText so a pathological regex doesn't bloat the
    // search_events row.
    const truncatedPattern = truncateChars(pattern, 500);
    logSearchEvent(this.daemonClient, {
      id: eventId,
      actor: 'claude',
      tool: 'mcp_qdrant',
      op: 'grep',
      queryText: truncatedPattern,
      topK: maxResults,
      projectId: tenantId,
      // A zero is only explainable with what the call narrowed by: an
      // alternation run as a literal, a glob that selects nothing and a branch
      // without the file all look the same without these.
      filters: {
        branch: concreteBranchFilter(branch),
        scope: options.scope === 'all' ? 'all' : undefined,
        regex: options.regex ? true : undefined,
        case_sensitive: options.caseSensitive === false ? false : undefined,
        path_glob: options.pathGlob,
        path_exclude: options.pathExclude,
      },
    });
  }

  private async executeSearch(
    pattern: string,
    regex: boolean,
    caseSensitive: boolean,
    contextLines: number,
    maxResults: number,
    offset: number,
    tenantId: string | undefined,
    branch: string | undefined,
    pathGlob: string | undefined,
    pathExclude: string | undefined,
    startTime: number,
    eventId: string,
    shaping: GrepShapingOptions,
    fallbackBranch?: string,
    echo: ProjectEcho = {},
    fallbackGuard?: FallbackGuard
  ): Promise<GrepResponse> {
    try {
      // Paging is a client-side slice over the daemon's deterministic order
      // (file, then line — the FTS request has no offset field), so fetch
      // deep enough to cover the requested window.
      const grepWindow = await this.fetchGrepWindow(
        {
          pattern,
          regex,
          caseSensitive,
          contextLines,
          tenantId,
          branch,
          fallbackBranch,
          fallbackGuard,
          pathGlob,
          pathExclude,
        },
        offset + maxResults
      );
      const { responses } = grepWindow;
      const dedupedMatches = grepWindow.matches;
      let matches = dedupedMatches.slice(offset, offset + maxResults);
      let truncated =
        responses.some((response) => response.truncated) ||
        dedupedMatches.length > offset + matches.length;
      // The scoped response's own total is the EXACT distinct count for its
      // branch scope — post-dedup and post-exclude, both now applied by the
      // daemon — so it is a trustworthy floor for a capped page, UNLESS this side
      // dropped rows the daemon counted (foreign-worktree paths, which only the
      // caller-aware filter here can judge). Then only what we kept is provable. Summing the responses — the original behaviour —
      // counted the overlapping set twice (4033 reported for 2033).
      let scopedTotal = grepWindow.droppedLocally > 0 ? 0 : grepWindow.scopedTotal;
      let message: string | undefined;
      let widenedFired = false;
      // Auto-widen on empty: a branch-scoped grep that finds nothing may simply
      // be missing content the daemon tagged under another branch — the daemon
      // only tags CHANGED files under a feature branch, so a file UNCHANGED on
      // the current branch stays indexed under the branch it was last modified
      // on and is invisible to a strict branch filter (and the recorded
      // base-branch fallback can be absent for ad-hoc branches). Re-run across
      // ALL branches. Fires ONLY when the scoped result is empty, so it never
      // dilutes good branch-scoped results (no cross-branch leak in that case).
      // Gate on offset === 0: an empty PAGE (offset at/past the end of the
      // match list) is a pagination boundary, not a scoping problem — widening
      // there would restart the search cross-branch and return page-1 hits
      // under a stale offset.
      if (matches.length === 0 && offset === 0) {
        const widened = await this.widenGrepToAllBranches(
          pattern,
          regex,
          caseSensitive,
          contextLines,
          maxResults,
          tenantId,
          branch,
          pathGlob,
          pathExclude
        );
        // The widened set is other branches' copies; a file this branch
        // deleted or changed must not come back as if it were this branch's
        // (see guardWidened). Without a fallback in play there is no guard.
        const guarded = widened
          ? await guardWidened(widened.matches, fallbackGuard, (m) => m.file)
          : undefined;
        if (widened && guarded && guarded.kept.length > 0) {
          widenedFired = true;
          matches = guarded.kept;
          truncated = widened.truncated;
          scopedTotal = widened.truncated
            ? guarded.kept.length
            : Math.max(guarded.kept.length, widened.totalMatches - guarded.withheld);
          message = widened.message;
          if (guarded.withheld > 0) {
            message = `${message} ${withheldNote(guarded.withheld, concreteBranchFilter(branch) ?? '')}`;
          }
        } else if (guarded && guarded.withheld > 0) {
          message = withheldNote(guarded.withheld, concreteBranchFilter(branch) ?? '');
        }
      }
      // NO automatic cross-project widen. A project-scoped grep (tenantId set)
      // that finds nothing must NOT silently return hits from OTHER repos — that
      // crosses the tenant data-isolation boundary without the caller opting in
      // (a confidential repo indexed in the same instance would leak into an
      // unrelated project's session). Offer scope:"all" as an explicit opt-in
      // instead of fetching cross-project data. When the search was already
      // cross-project (scope:"all" → no tenantId), it's a genuine total miss.
      if (matches.length === 0 && offset > 0 && message === undefined) {
        // Empty PAGE, not an empty result: say so instead of running the
        // empty-result diagnosis (which would wrongly report "pattern absent").
        message =
          `Offset ${offset} is at or beyond the end of the match list ` +
          `(${dedupedMatches.length} deduped match(es) total). Restart from offset 0 ` +
          `or lower the offset.`;
      }
      if (matches.length === 0 && message === undefined) {
        // Before the generic hints, try to explain the emptiness SPECIFICALLY:
        // a path filter that dropped everything, or a branch with no index.
        // A bare "No matches" otherwise conflates "pattern absent" with "the
        // filter/branch hid it" — the silent-zero trap. Only for project scope
        // (tenantId set); best-effort, never throws.
        const diagnosis = tenantId
          ? await this.diagnoseEmptyGrep(
              pattern,
              regex,
              caseSensitive,
              contextLines,
              tenantId,
              branch,
              pathGlob,
              pathExclude
            )
          : undefined;
        if (diagnosis) {
          message = diagnosis;
        } else {
          if (tenantId) {
            // A project-scoped miss is far more often local index lag (the daemon
            // trailing recent commits) than the pattern living in another repo, so
            // probe the queue and lead the hint with that instead of scope:"all"
            // (field feedback 2026-07-28; wording shared via indexLagCaveat).
            const progress = await fetchIndexingProgress(this.daemonClient, tenantId);
            message = grepScopeOptInHint(pattern, indexLagCaveat(progress));
          } else {
            message = grepEmptyRecoveryHint(pattern);
          }
          // A literal multi-token miss is often just a spacing / type-annotation
          // mismatch, not a true absence — nudge toward a whitespace-tolerant regex.
          if (!regex) {
            const ws = whitespaceSensitivityHint(pattern, true);
            if (ws) message += ` ${ws}`;
          }
        }
      }
      // Collapse the per-match branch field BEFORE shaping so the byte budget
      // and economy reflect what actually ships: the daemon returns the full
      // `file_metadata.branches` mirror, a ~60-name comma dump per hit in a
      // many-branch repo. Redundant on a concrete-branch grep (every hit is on
      // your branch), noise on a sweep unless the set is small. `branch` here is
      // the effectiveBranch; concreteBranchFilter maps a "*" sweep to undefined.
      collapseGrepBranchField(matches, concreteBranchFilter(branch));
      // Shaping (spec 20 §3.2): per-line cap + global response byte budget,
      // applied BEFORE the economy is computed so bytes_out reflects what
      // actually ships. Grep matches are line-scoped, but minified/generated
      // one-liners and high maxResults × contextLines sweeps still explode
      // without a bound — the same budget semantics as the search tool.
      const shaped = shapeGrepMatches(matches, shaping);
      // is_test parity with the semantic path (which reads the Qdrant ingest
      // tags): FTS rows carry no tags, so read the daemon's verdict back from
      // tracked_files by absolute path. Best-effort and project-scope only.
      if (tenantId && this.stateManager) {
        const testFlags = lookupTestFlags(
          this.stateManager,
          tenantId,
          shaped.matches.map((m) => m.file)
        );
        for (const m of shaped.matches) {
          if (testFlags.get(m.file) === true) m.is_test = true;
        }
      }
      const economy = computeGrepEconomy(shaped.matches);
      // Effectiveness signals (spec 20 §1.2): a retrieve() of one of these
      // files within the escalation window links back via parent_event_id.
      // Uses the SHAPED matches — refs the agent actually received (a
      // budget-dropped match never reached it, so it cannot escalate).
      effectivenessTracker.noteHits(
        eventId,
        shaped.matches.map((m) => m.file)
      );
      // A stalled queue or an unpulled main checkout makes grep answer from an
      // index that no longer matches the code; say so in-band (project scope,
      // cached per minute).
      const { indexStale, checkoutStale } = tenantId
        ? await fetchReadWarnings(tenantId, (t) => fetchIndexingProgress(this.daemonClient, t))
        : {};
      const latencyMs = Date.now() - startTime;
      finishToolEvent(this.daemonClient, eventId, {
        resultCount: shaped.matches.length,
        latencyMs,
        bytesIn: economy.bytesIn,
        bytesOut: economy.bytesOut,
        toolVersion: MCP_SERVER_VERSION,
        shapeMode: shaped.shapeMode,
        hitsTruncated: shaped.hitsTruncated,
      });
      // Budget drops get their own signal — do NOT fold them into `truncated`,
      // whose long-standing meaning is "the daemon capped the match set at
      // maxResults" with "raise maxResults / narrow the pattern" as the remedy.
      // A budget drop needs a DIFFERENT lever, so overloading the flag sends
      // pre-existing consumers into a raise-maxResults retry loop that returns
      // the identical page. The message teaches the right knob in-band.
      if (shaped.dropped > 0) {
        const budgetNote =
          `Response byte budget dropped ${shaped.dropped} trailing match(es) — ` +
          `continue from next_offset, narrow with pathGlob, lower contextLines, ` +
          `or raise maxResponseBytes.`;
        message = message ? `${message} ${budgetNote}` : budgetNote;
      }
      // Alternation absence-trap guard: any hidden tail (daemon cap OR budget
      // drop) makes per-branch coverage of an alternation regex unprovable.
      const alternationNote = alternationTruncationHint(
        regex,
        pattern,
        truncated || shaped.dropped > 0
      );
      if (alternationNote) {
        message = message ? `${message} ${alternationNote}` : alternationNote;
      }
      // More matches remain past this page when the pre-widen `truncated`
      // already said so (daemon cap or window end) or the byte budget cut the
      // tail. Suppressed after an auto-widen: paging re-runs the SCOPED query,
      // so a widened next_offset would dangle — page the widened set by
      // passing branch:"*" explicitly instead.
      const moreRemain = !widenedFired && (truncated || shaped.dropped > 0);
      // Worktree callers get MAIN-anchored paths; tell them how to Read their own
      // copy once (only worth saying when there are paths to translate).
      const wtNote = shaped.matches.length > 0 ? worktreeReadNote() : undefined;
      // Untruncated: the deduped set IS the full surface, so the count is exact.
      // Truncated: report the best FLOOR we can prove — the scoped response's
      // exact total, the page we are returning, and whatever we deduped — and
      // let `truncated: true` carry "there is more". Reporting a sum over
      // overlapping branch scopes made this number overstate by up to 2x, which
      // is the dangerous direction: it sizes work that does not exist.
      const totalMatchesOut = truncated
        ? Math.max(offset + matches.length, dedupedMatches.length, scopedTotal)
        : widenedFired
          ? matches.length
          : dedupedMatches.length;
      // countOnly: the caller wants the SIZE of the surface, not the surface.
      // Drop everything that only makes sense alongside match bodies —
      // worktree path note, byte-budget report, next_offset — and keep the
      // count plus the honesty flags about it.
      if (shaping.countOnly === true) {
        return {
          success: true,
          ...echo,
          total_matches: totalMatchesOut,
          truncated,
          latency_ms: latencyMs,
          ...(message ? { message } : {}),
          ...(indexStale ? { index_stale: indexStale } : {}),
          ...(checkoutStale ? { checkout_stale: checkoutStale } : {}),
        };
      }
      return {
        success: true,
        ...echo,
        matches: shaped.matches,
        ...(wtNote ? { worktree: wtNote } : {}),
        // Exact when `truncated` is false; a floor (never an overstatement) when
        // it is true. See where totalMatchesOut is computed.
        total_matches: totalMatchesOut,
        truncated,
        latency_ms: latencyMs,
        ...(message ? { message } : {}),
        ...(indexStale ? { index_stale: indexStale } : {}),
        ...(checkoutStale ? { checkout_stale: checkoutStale } : {}),
        ...(shaped.dropped > 0 ? { budget_truncated: { dropped: shaped.dropped } } : {}),
        ...(shaped.matches.length > 0 && moreRemain
          ? { next_offset: offset + shaped.matches.length }
          : {}),
      };
    } catch (error) {
      const latencyMs = Date.now() - startTime;
      finishToolEvent(this.daemonClient, eventId, {
        resultCount: 0,
        latencyMs,
        bytesIn: 0,
        bytesOut: 0,
        toolVersion: MCP_SERVER_VERSION,
        outcome: 'error',
      });
      return grepError(
        `Grep failed: ${error instanceof Error ? error.message : 'unknown error'}`,
        latencyMs
      );
    }
  }

  /**
   * Fetch enough rows to fill `[0, windowEnd)` of the merged, locally filtered,
   * deduped match list — or everything the daemon has, whichever is smaller.
   *
   * A page may only come back SHORT when the daemon has nothing more. Anything
   * that removes rows between the daemon and the page — the caller-aware
   * foreign-worktree drop, or fallback rows for paths the scope already covers —
   * would otherwise leave a short or empty page with `truncated: true`; and since
   * `offset` indexes the FILTERED list, the caller could not page past it
   * either. So the window is refetched deeper until it fills. The daemon caches
   * a query's full result set (its cache key ignores `max_results`), which makes
   * each deeper round a re-slice rather than a re-scan.
   */
  private async fetchGrepWindow(query: GrepWindowQuery, windowEnd: number): Promise<GrepWindow> {
    let depth = windowEnd;
    let best = await this.fetchGrepWindowOnce(query, depth);
    for (let round = 2; round <= GREP_REFILL_MAX_ROUNDS; round += 1) {
      const short = best.matches.length < windowEnd;
      const moreUpstream = best.responses.some((response) => response.truncated);
      if (!short || !moreUpstream || depth >= GREP_REFILL_MAX_DEPTH) break;
      depth = Math.min(GREP_REFILL_MAX_DEPTH, depth * 4);
      const deeper = await this.fetchGrepWindowOnce(query, depth);
      // A deeper fetch of the same query is a superset — unless the index moved
      // between calls (it is live, and the daemon's cache lasts seconds). Never
      // trade a window for a worse one; stop refilling instead.
      if (deeper.matches.length < best.matches.length) break;
      best = deeper;
    }
    return best;
  }

  /** One fetch at a fixed depth: scoped query, then (when sound) the fallback. */
  private async fetchGrepWindowOnce(query: GrepWindowQuery, depth: number): Promise<GrepWindow> {
    const request = (branch: string | undefined): ReturnType<typeof buildGrepRequest> =>
      buildGrepRequest(
        query.pattern,
        query.regex,
        query.caseSensitive,
        query.contextLines,
        depth,
        query.tenantId,
        branch,
        query.pathGlob,
        query.pathExclude
      );
    const scoped = await this.daemonClient.textSearch(request(query.branch));
    const responses = [scoped];
    // Fallback rows sort after every scoped row, so while the scoped response is
    // truncated they cannot reach this window — and the set of paths the scope
    // covers is only completely known once it is NOT truncated. Merging earlier
    // let a stale base-branch generation in for a path the scope carries beyond
    // the fetched rows. Skipping it also saves a daemon round trip.
    let fallbackRows: GrepMatch[] = [];
    if (query.fallbackBranch && !scoped.truncated) {
      const fallback = await this.daemonClient.textSearch(request(query.fallbackBranch));
      responses.push(fallback);
      fallbackRows = mapGrepMatches(fallback.matches);
      // Only paths whose trunk copy IS the branch's copy may fill in: not
      // changed between the tips, not held by the branch (see fallback-guard).
      if (query.fallbackGuard) {
        fallbackRows = await query.fallbackGuard.admit(fallbackRows, (m) => m.file);
      }
    }
    // The fallback may only FILL IN paths the scope lacks — never add an older
    // generation of a path the scope carries. Same rule `list` applies in SQL.
    const merged = mergeFallbackByMissingPath(
      mapGrepMatches(scoped.matches),
      fallbackRows,
      (m) => m.file
    );
    const filtered = filterGrepMatchesByExclude(merged, query.pathExclude, query.pathGlob);
    return {
      responses,
      scopedTotal: scoped.total_matches,
      matches: dedupGrepMatches(filtered),
      droppedLocally: merged.length - filtered.length,
    };
  }

  /**
   * On an empty branch-scoped result, re-run the grep across ALL branches and
   * return the widened matches (+ a message noting the widening).
   *
   * Returns `undefined` when no widening applies (no tenant, or the branch was
   * already "*"/unset) or when the all-branches query is also empty — in which
   * case the caller keeps its (empty) branch-scoped result unchanged.
   */
  private async widenGrepToAllBranches(
    pattern: string,
    regex: boolean,
    caseSensitive: boolean,
    contextLines: number,
    maxResults: number,
    tenantId: string | undefined,
    branch: string | undefined,
    pathGlob: string | undefined,
    pathExclude: string | undefined
  ): Promise<
    | {
        matches: GrepMatch[];
        truncated: boolean;
        totalMatches: number;
        message: string;
      }
    | undefined
  > {
    const concreteBranch = concreteBranchFilter(branch);
    if (!tenantId || !concreteBranch) return undefined;
    try {
      // Same window rules as the scoped read — exclude applied by the daemon,
      // short pages refetched, a floor only when nothing was dropped here.
      const widened = await this.fetchGrepWindow(
        {
          pattern,
          regex,
          caseSensitive,
          contextLines,
          tenantId,
          branch: '*',
          fallbackBranch: undefined,
          pathGlob,
          pathExclude,
        },
        maxResults
      );
      const matches = widened.matches.slice(0, maxResults);
      if (matches.length === 0) return undefined;
      return {
        matches,
        truncated:
          widened.responses.some((response) => response.truncated) ||
          widened.matches.length > matches.length,
        totalMatches: widened.droppedLocally > 0 ? 0 : widened.scopedTotal,
        message: branchWideningMessage(concreteBranch),
      };
    } catch {
      return undefined;
    }
  }

  /**
   * Explain a still-empty project-scoped result before falling back to the
   * generic hints, via the shared {@link diagnoseEmptyResult} probes (path
   * filter excluded everything → case sensitivity hid it → branch has no
   * indexed content). The `countWithoutPathFilter` closure re-runs the same
   * branch scope with NO path filter (no `pathGlob` sent, no `pathExclude`
   * post-filter). The case probe — supplied only when this grep ran
   * case-sensitively — re-runs the same pattern and path filters
   * case-INSENSITIVELY across all branches (the auto-widen already proved the
   * case-sensitive form absent everywhere), so a camelCase-hidden identifier
   * (`declineReason` inside `getDeclineReason`) is surfaced instead of read
   * as "does not exist".
   */
  private async diagnoseEmptyGrep(
    pattern: string,
    regex: boolean,
    caseSensitive: boolean,
    contextLines: number,
    tenantId: string,
    branch: string | undefined,
    pathGlob: string | undefined,
    pathExclude: string | undefined
  ): Promise<string | undefined> {
    return diagnoseEmptyResult({
      tenantId,
      // Lead with the metacharacter verdict when a literal grep carries one.
      ...(regex ? {} : { literalPattern: pattern, regexRetryHint: 'Retry with regex:true.' }),
      branch,
      pathGlob,
      pathExclude,
      searchDbReader: this.searchDbReader,
      countWithoutPathFilter: async () => {
        const resp = await this.daemonClient.textSearch(
          buildGrepRequest(
            pattern,
            regex,
            caseSensitive,
            contextLines,
            EMPTY_DIAGNOSIS_PROBE_LIMIT,
            tenantId,
            branch,
            undefined // drop pathGlob; no pathExclude post-filter either
          )
        );
        return dedupGrepMatches(mapGrepMatches(resp.matches)).length;
      },
      ...(caseSensitive
        ? {
            probeCaseInsensitive: async (): Promise<CaseProbeResult> => {
              const resp = await this.daemonClient.textSearch(
                buildGrepRequest(
                  pattern,
                  regex,
                  false, // the only knob flipped
                  0,
                  EMPTY_DIAGNOSIS_PROBE_LIMIT,
                  tenantId,
                  '*', // any branch — case-sensitive was already 0 everywhere
                  pathGlob,
                  pathExclude
                )
              );
              const matches = dedupGrepMatches(
                filterGrepMatchesByExclude(mapGrepMatches(resp.matches), pathExclude, pathGlob)
              );
              const first = matches[0];
              return {
                count: matches.length,
                ...(first ? { sample: { file: first.file, content: first.content } } : {}),
              };
            },
            caseRetryHint: 'Retry with caseSensitive:false.',
          }
        : {}),
    });
  }

  /**
   * Resolve project ID from current working directory
   */
}
