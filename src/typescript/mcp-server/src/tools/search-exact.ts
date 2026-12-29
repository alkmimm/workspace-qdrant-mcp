/**
 * FTS5 exact/substring search via daemon's TextSearchService.
 */

import type { QdrantClient } from '@qdrant/js-client-rest';
import type { DaemonClient } from '../clients/daemon-client.js';
import { describeQdrantError } from '../clients/qdrant-error.js';
import type { TextSearchResponse } from '../clients/grpc-types.js';
import type { SqliteStateManager } from '../clients/sqlite-state-manager.js';
import type { SearchDbReader } from '../clients/search-db-reader.js';
import type { ProjectDetector } from '../utils/project-detector.js';
import type {
  SearchOptions,
  SearchResult,
  SearchResponse,
  FilterParams,
  SearchScope,
} from './search-types.js';
import { PROJECTS_COLLECTION } from './search-types.js';
import { attachIndexingProgress, fetchIndexingProgress } from './search-helpers.js';
import { buildFilter } from './search-filters.js';
import { filterResultsByPathExclude } from './search-path-filters.js';
import { FIELD_CONTENT, FIELD_TITLE } from '../common/native-bridge.js';
import {
  applyEffectiveBranch,
  collapseResultBranchFields,
  concreteBranchFilter,
  mergeFallbackByMissingPath,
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
} from './empty-diagnosis.js';
import { whitespaceSensitivityHint } from './exact-hints.js';
import { lookupFileAnnotations } from './test-flag.js';

/**
 * Resolution outcome for exact-search tenant scoping.
 *
 * Closes F-004: project-scope exact search MUST refuse to run when no
 * tenant can be resolved — without a tenant the daemon's FTS query
 * builder drops the `fm.tenant_id = ?` clause and broadens to every
 * tenant in the FTS index.
 */
type ExactSearchTenantResolution =
  | { kind: 'tenant'; tenantId: string; projectPath?: string | undefined }
  | { kind: 'unscoped' } // explicit `scope: 'all'` — caller asked for global FTS
  | { kind: 'unresolved'; problem?: string | undefined }; // project-scope but no tenant could be found

async function resolveExactSearchTenant(
  options: SearchOptions,
  projectDetector: ProjectDetector,
  stateManager: SqliteStateManager
): Promise<ExactSearchTenantResolution> {
  if (options.scope === 'all') return { kind: 'unscoped' };
  const identity = await resolveProjectIdentity(
    projectDetector,
    options.projectId,
    true,
    stateManager
  );
  if (identity.projectId) {
    return {
      kind: 'tenant',
      tenantId: identity.projectId,
      projectPath: identity.projectPath,
    };
  }
  return { kind: 'unresolved', problem: identity.problem };
}

/** Map daemon text search matches to SearchResult array. */
function mapExactResults(
  matches: Array<{
    file_path: string;
    line_number: number;
    content: string;
    tenant_id?: string;
    branch?: string;
    context_before?: string[];
    context_after?: string[];
  }>
): SearchResult[] {
  return matches.map((m, idx) => ({
    id: `${m.file_path}:${m.line_number}`,
    score: 1.0 - idx * 0.001,
    collection: PROJECTS_COLLECTION,
    content: m.content,
    metadata: {
      file_path: m.file_path,
      line_number: m.line_number,
      tenant_id: m.tenant_id,
      // The branch(es) the hit is actually indexed under (daemon mirror).
      // collapseResultBranchFields below trims it to signal: omitted when it
      // equals the queried branch, collapsed to "*"+count when it fans out. A
      // fallback/base-branch hit keeps its real branch (differs from the query).
      ...(m.branch ? { branch: m.branch } : {}),
      context_before: m.context_before,
      context_after: m.context_after,
      _search_type: 'exact',
    },
  }));
}

// Exact-mode dedup is (file, line, content)-keyed and intentionally does NOT
// apply the semantic pipeline's cross-file identical-BODY collapse
// (dedupeIdenticalBodies): exact hits are single lines, and identical lines
// across different files (imports, common statements) are legitimate distinct
// results, not vendored-copy noise.
/** A payload value as text, or `undefined` when it holds nothing printable. */
function scalarText(value: unknown): string | undefined {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
}

function dedupeExactResults(results: SearchResult[]): SearchResult[] {
  const seen = new Set<string>();
  const out: SearchResult[] = [];
  const keySep = '\0';
  for (const result of results) {
    const file = scalarText(result.metadata?.file_path) ?? result.id;
    const line = scalarText(result.metadata?.line_number) ?? '';
    const key = `${file}${keySep}${line}${keySep}${result.content}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(result);
  }
  return out;
}

/** Build the text search request from search options. `caseSensitive` is
 *  always true on the result path (exact search exposes no case knob); the
 *  empty-result case probe is the only caller that flips it. */
function buildExactSearchRequest(
  options: SearchOptions,
  tenantId: string | undefined,
  caseSensitive = true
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
    pattern: options.query,
    regex: false,
    case_sensitive: caseSensitive,
    context_lines: options.contextLines ?? 0,
    max_results: options.limit ?? 100,
  };
  if (tenantId) request.tenant_id = tenantId;
  // `branch: "*"` is the documented "any branch" opt-out (see
  // buildSearchOptions / search-filters.ts buildBranchCondition). The
  // daemon FTS query builder has no "*" concept — it would filter
  // `fm.branch = '*'` literally and match nothing — so drop the filter
  // entirely, matching the Qdrant path's behaviour.
  if (options.branch && options.branch !== '*') request.branch = options.branch;
  if (options.pathGlob) request.path_glob = options.pathGlob;
  // The daemon applies the exclude BEFORE its result cap. Filtering only here,
  // after the cap, let excluded paths fill the page: `limit:500` found 1 of 13
  // real hits. The local `filterResultsByPathExclude` still runs (it also drops
  // foreign-worktree paths, which only this side can judge).
  if (options.pathExclude) request.path_exclude = options.pathExclude;
  return request;
}

/** Deepest refetch when filling a page — the daemon's own result ceiling. */
const EXACT_REFILL_MAX_DEPTH = 10_000;
/** Refetch rounds before settling for a short page (depth ×4 per round). */
const EXACT_REFILL_MAX_ROUNDS = 6;

/** The merged, deduped, filtered results of one exact-search window fetch. */
interface ExactWindow {
  /** Responses actually used: scoped first, then the fallback when merged. */
  responses: TextSearchResponse[];
  /** The scoped response's distinct, post-exclude total for its branch scope. */
  scopedTotal: number;
  results: SearchResult[];
  /** Rows the LOCAL filter removed — counted by `scopedTotal`, never served. */
  droppedLocally: number;
}

/**
 * Fetch enough rows to fill `[0, windowEnd)` of the merged, deduped, filtered
 * list — or everything the daemon has, whichever is smaller. Same contract as
 * grep's `fetchGrepWindow`: a page may come back short only when the daemon has
 * nothing more, so a window the local filter thinned is refetched deeper. The
 * daemon caches a query's full result set (its cache key ignores `max_results`),
 * so each deeper round is a re-slice, not a re-scan.
 */
async function fetchExactWindow(
  daemonClient: DaemonClient,
  options: SearchOptions,
  tenantId: string | undefined,
  fallbackBranch: string | undefined,
  windowEnd: number,
  fallbackGuard?: FallbackGuard
): Promise<ExactWindow> {
  let depth = windowEnd;
  let best = await fetchExactWindowOnce(
    daemonClient,
    options,
    tenantId,
    fallbackBranch,
    depth,
    fallbackGuard
  );
  for (let round = 2; round <= EXACT_REFILL_MAX_ROUNDS; round += 1) {
    const short = best.results.length < windowEnd;
    const moreUpstream = best.responses.some((response) => response.truncated);
    if (!short || !moreUpstream || depth >= EXACT_REFILL_MAX_DEPTH) break;
    depth = Math.min(EXACT_REFILL_MAX_DEPTH, depth * 4);
    const deeper = await fetchExactWindowOnce(
      daemonClient,
      options,
      tenantId,
      fallbackBranch,
      depth,
      fallbackGuard
    );
    // A deeper fetch of the same query is a superset — unless the index moved
    // between calls (it is live, and the daemon's cache lasts seconds). Never
    // trade a window for a worse one; stop refilling instead.
    if (deeper.results.length < best.results.length) break;
    best = deeper;
  }
  return best;
}

/** One fetch at a fixed depth: scoped query, then (when sound) the fallback. */
async function fetchExactWindowOnce(
  daemonClient: DaemonClient,
  options: SearchOptions,
  tenantId: string | undefined,
  fallbackBranch: string | undefined,
  depth: number,
  fallbackGuard?: FallbackGuard
): Promise<ExactWindow> {
  const scoped = await daemonClient.textSearch(
    buildExactSearchRequest({ ...options, limit: depth }, tenantId)
  );
  const responses = [scoped];
  // Fallback rows sort after every scoped row, so while the scoped response is
  // truncated they cannot reach this window — and the paths the scope covers are
  // only completely known once it is NOT truncated. Merging earlier let a stale
  // base-branch generation in for a path the scope carries beyond the fetch.
  let fallbackResults: SearchResult[] = [];
  if (fallbackBranch && !scoped.truncated) {
    const fallback = await daemonClient.textSearch(
      buildExactSearchRequest({ ...options, branch: fallbackBranch, limit: depth }, tenantId)
    );
    responses.push(fallback);
    fallbackResults = mapExactResults(fallback.matches);
    // Only paths whose trunk copy IS the branch's copy may fill in: not
    // changed between the tips, not held by the branch (see fallback-guard).
    if (fallbackGuard) {
      fallbackResults = await fallbackGuard.admit(
        fallbackResults,
        (r) => r.metadata['file_path'] as string | undefined
      );
    }
  }
  // The fallback may only FILL IN paths the scope lacks — never add the base
  // branch's older generation of a path the scope carries. Same rule `list`
  // applies in SQL and grep applies too.
  const merged = dedupeExactResults(
    mergeFallbackByMissingPath(
      mapExactResults(scoped.matches),
      fallbackResults,
      (r) => r.metadata['file_path'] as string | undefined
    )
  );
  // Hard per-call exclude (`pathExclude`) — already applied by the daemon before
  // its cap, so here it is a belt-and-braces no-op — and the default
  // foreign-worktree drop, which only this side can judge. UNCONDITIONAL: the
  // worktree drop must run even with no pathExclude — guarding on pathExclude
  // made the exact lane the one production path that still returned
  // foreign-checkout paths (review finding, 2026-08-13).
  const results = filterResultsByPathExclude(merged, options.pathExclude, options.pathGlob);
  return {
    responses,
    scopedTotal: scoped.total_matches,
    results,
    droppedLocally: merged.length - results.length,
  };
}

/**
 * Whether the all-branches scope holds matches that `pathExclude` alone removed.
 *
 * The exclude now runs in the daemon, before its cap, so an excluded hit never
 * comes back here to be counted — and that count is what let this surface say
 * "matches exist on other branches but pathExclude removed them all" instead of
 * the misleading "may be genuinely absent". One small probe without the exclude
 * (keeping the include glob and the foreign-worktree drop) recovers the signal.
 * It only runs on an empty, excluded, already-widened result.
 */
async function widenedScopeHasExcludedMatches(
  daemonClient: DaemonClient,
  options: SearchOptions,
  tenantId: string | undefined
): Promise<boolean> {
  const probeOptions: SearchOptions = {
    ...options,
    branch: '*',
    limit: EMPTY_DIAGNOSIS_PROBE_LIMIT,
  };
  delete probeOptions.pathExclude;
  try {
    const probe = await daemonClient.textSearch(buildExactSearchRequest(probeOptions, tenantId));
    const kept = filterResultsByPathExclude(
      dedupeExactResults(mapExactResults(probe.matches)),
      undefined,
      options.pathGlob
    );
    return kept.length > 0;
  } catch {
    return false; // a diagnosis courtesy — never fail the search over it
  }
}

/** Build the response returned when project-scope exact search has no
 * resolvable tenant. Closes F-004 (no broadening to all FTS tenants). */
function unresolvedTenantResponse(options: SearchOptions, problem?: string): SearchResponse {
  return {
    results: [],
    total: 0,
    query: options.query,
    mode: 'keyword',
    scope: options.scope ?? 'project',
    collections_searched: [],
    status: 'uncertain',
    status_reason:
      problem ??
      'Project scope requested but no project could be resolved. ' +
        'Pass `projectId` explicitly, run from a registered project directory, ' +
        'or set `scope: "all"` to search across every indexed tenant.',
  };
}

/**
 * Exact/substring search over a NON-`projects` collection (scratchpad,
 * libraries) via a tenant-scoped Qdrant scroll + substring match.
 *
 * The daemon's FTS5 index only covers project CODE lines, so the normal exact
 * path silently searched `projects` and returned nothing for a phrase that
 * lives in, e.g., the scratchpad (`collections_searched:["projects"]`). Honour
 * the requested `collection` instead: scroll it under the same tenant filter the
 * semantic path builds, then substring-match `content`/`title` case-sensitively
 * (same case semantics as the FTS path). scratchpad/libraries are NOT
 * branch-scoped, so no branch condition is applied.
 */
async function exactSearchInCollection(
  qdrantClient: QdrantClient,
  collection: string,
  options: SearchOptions,
  tenantId: string | undefined,
  eventId: string,
  stateManager: SqliteStateManager,
  startTime: number
): Promise<SearchResponse> {
  const scope = options.scope ?? 'project';
  const filterParams: FilterParams = {
    collection,
    scope,
    projectId: tenantId,
    branch: undefined, // scratchpad/libraries are not branch-scoped
    fallbackBranch: undefined,
    fileType: options.fileType,
    libraryName: options.libraryName,
    tag: options.tag,
    tags: options.tags,
    pathGlob: options.pathGlob,
    component: options.component,
    basePoints: undefined,
  };
  const filter = buildFilter(filterParams);
  const limit = options.limit ?? 100;
  // Honour the caller's page offset (parity with the projects FTS path and
  // retrieve): skip the first `offset` matches, over-fetch to cover the window.
  const rawOffset = options.offset ?? 0;
  const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
  let skipped = 0;
  const needle = options.query;
  const results: SearchResult[] = [];
  try {
    const scrolled = await qdrantClient.scroll(collection, {
      // Over-fetch: the substring filter runs locally over the scrolled page.
      limit: Math.max((offset + limit) * 4, 100),
      with_payload: true,
      ...(filter ? { filter } : {}),
    });
    for (const point of scrolled.points) {
      const content = (point.payload?.[FIELD_CONTENT] as string) ?? '';
      const title = (point.payload?.[FIELD_TITLE] as string) ?? '';
      if (!content.includes(needle) && !title.includes(needle)) continue;
      if (skipped < offset) {
        skipped += 1;
        continue;
      }
      const result: SearchResult = {
        id: String(point.id),
        score: 1.0 - results.length * 0.001,
        collection,
        content,
        metadata: { ...point.payload, _search_type: 'exact' },
      };
      if (title) result.title = title;
      results.push(result);
      if (results.length >= limit) break;
    }
  } catch (error) {
    stateManager.updateSearchEvent(eventId, {
      resultCount: 0,
      latencyMs: Date.now() - startTime,
      outcome: 'error',
    });
    return {
      results: [],
      total: 0,
      query: options.query,
      mode: 'keyword',
      scope,
      collections_searched: [],
      status: 'uncertain',
      status_reason: `Exact search failed: ${describeQdrantError(error)}`,
    };
  }
  // Hard per-call exclude (`pathExclude`) — parity with the projects path. Rare
  // for scratchpad/libraries (they carry no file path), but honour it uniformly.
  const finalResults = filterResultsByPathExclude(results, options.pathExclude, options.pathGlob);
  stateManager.updateSearchEvent(eventId, {
    resultCount: finalResults.length,
    latencyMs: Date.now() - startTime,
  });
  return {
    results: finalResults,
    total: finalResults.length,
    query: options.query,
    mode: 'keyword',
    scope,
    collections_searched: [collection],
  };
}

/**
 * Execute FTS5 exact/substring search via daemon's TextSearchService.
 * Maps TextSearchResponse to the standard SearchResponse format.
 */
export async function searchExact(
  qdrantClient: QdrantClient,
  daemonClient: DaemonClient,
  stateManager: SqliteStateManager,
  projectDetector: ProjectDetector,
  options: SearchOptions,
  eventId: string,
  searchDbReader?: SearchDbReader
): Promise<SearchResponse> {
  const startTime = Date.now();
  const resolution = await resolveExactSearchTenant(options, projectDetector, stateManager);

  if (resolution.kind === 'unresolved') {
    // F-004: refuse to broaden to every tenant in the FTS index. The
    // pre-fix code path omitted `tenant_id` from the daemon request and
    // the Rust query builder then dropped its `fm.tenant_id = ?`
    // clause, returning cross-tenant matches.
    stateManager.logSearchEvent({
      id: eventId,
      actor: options.telemetryActor ?? 'claude',
      tool: 'mcp_qdrant',
      op: 'search_exact',
      queryText: options.query,
    });
    stateManager.updateSearchEvent(eventId, {
      resultCount: 0,
      latencyMs: Date.now() - startTime,
      outcome: 'unresolved_tenant',
    });
    return unresolvedTenantResponse(options, resolution.problem);
  }

  const tenantId = resolution.kind === 'tenant' ? resolution.tenantId : undefined;
  const effectiveBranch = resolveEffectiveBranch({
    explicitBranch: options.branch,
    scope: options.scope ?? 'project',
    projectId: tenantId,
    projectPath: resolution.kind === 'tenant' ? resolution.projectPath : undefined,
  });
  const effectiveOptions = applyEffectiveBranch(options, effectiveBranch);
  stateManager.logSearchEvent({
    id: eventId,
    projectId: tenantId,
    actor: options.telemetryActor ?? 'claude',
    tool: 'mcp_qdrant',
    op: 'search_exact',
    queryText: effectiveOptions.query,
    filters: {
      branch: effectiveBranch && effectiveBranch !== '*' ? effectiveBranch : undefined,
      scope: options.scope === 'all' ? 'all' : undefined,
      collection: options.collection,
      path_glob: options.pathGlob,
      path_exclude: options.pathExclude,
    },
  });

  // The daemon FTS5 index only covers `projects` code lines. When the caller
  // explicitly targets another collection (scratchpad/libraries), honour it via
  // a scoped Qdrant scroll instead of silently searching `projects`.
  if (options.collection && options.collection !== PROJECTS_COLLECTION) {
    return exactSearchInCollection(
      qdrantClient,
      options.collection,
      effectiveOptions,
      tenantId,
      eventId,
      stateManager,
      startTime
    );
  }

  const concreteEffective = concreteBranchFilter(effectiveBranch);
  let baseBranch: string | null = null;
  let watchFolderId: string | null = null;
  if (tenantId && concreteEffective) {
    watchFolderId = stateManager.getWatchFolderIdByTenantId(tenantId);
    if (watchFolderId) baseBranch = stateManager.getBaseBranch(watchFolderId, concreteEffective);
  }
  const fallbackBranch = resolveFallbackBranch({ effectiveBranch, baseBranch });
  const fallbackGuard = createFallbackGuard({
    stateManager,
    watchFolderId,
    projectRoot: resolution.kind === 'tenant' ? resolution.projectPath : undefined,
    branch: concreteEffective,
    fallbackBranch,
  });

  return executeAndLogSearch(
    daemonClient,
    stateManager,
    effectiveOptions,
    tenantId,
    eventId,
    startTime,
    fallbackBranch,
    searchDbReader,
    fallbackGuard
  );
}

async function executeAndLogSearch(
  daemonClient: DaemonClient,
  stateManager: SqliteStateManager,
  options: SearchOptions,
  tenantId: string | undefined,
  eventId: string,
  startTime: number,
  fallbackBranch?: string,
  searchDbReader?: SearchDbReader,
  fallbackGuard?: FallbackGuard
): Promise<SearchResponse> {
  try {
    const requestedBranch = concreteBranchFilter(options.branch);
    const limit = options.limit ?? 100;
    // Pagination parity with grep and the vector path (P1.5 C): `offset` slices
    // the deduped list, so the fetch has to reach `offset + limit`. Requesting
    // only `limit` rows made every page past the first EMPTY — measured: offset
    // 5 and 10 returned 0 of 2042 matches — and next_offset never appeared.
    const offset = Math.max(0, options.offset ?? 0);
    const windowEnd = offset + limit;
    let exactWindow = await fetchExactWindow(
      daemonClient,
      options,
      tenantId,
      fallbackBranch,
      windowEnd,
      fallbackGuard
    );
    // Auto-widen on empty (parity with grep): a branch-scoped exact search that
    // finds nothing may be missing content the daemon tagged under another branch
    // (a file unchanged on the current branch stays indexed under the branch it
    // was last modified on). Re-run across ALL branches. Fires ONLY when the
    // scoped result set is empty — the whole set, not this page, so paging past
    // the end is never mistaken for a scoping miss.
    let branchWidened = false;
    let widenedAllExcluded = false;
    let widenedWithheld = 0;
    if (exactWindow.results.length === 0 && requestedBranch) {
      const widened = await fetchExactWindow(
        daemonClient,
        { ...options, branch: '*' },
        tenantId,
        undefined,
        windowEnd
      );
      // Other branches' copies of files this branch deleted or changed are
      // not this branch's content (see guardWidened).
      const guarded = await guardWidened(
        widened.results,
        fallbackGuard,
        (r) => r.metadata['file_path'] as string | undefined
      );
      widenedWithheld = guarded.withheld;
      if (guarded.kept.length > 0) {
        exactWindow = {
          ...widened,
          results: guarded.kept,
          scopedTotal: Math.max(guarded.kept.length, widened.scopedTotal - guarded.withheld),
        };
        branchWidened = true;
      } else if (options.pathExclude) {
        widenedAllExcluded = await widenedScopeHasExcludedMatches(daemonClient, options, tenantId);
      }
    }
    // NO automatic cross-project widen. A project-scoped exact search (tenantId
    // set) that finds nothing must NOT silently return hits from OTHER tenants —
    // that crosses the tenant data-isolation boundary without the caller opting
    // in (a confidential repo indexed in the same instance would leak into an
    // unrelated project's session). On an empty project result we surface a hint
    // offering scope:"all" (below) instead of fetching cross-project data here.
    const { responses } = exactWindow;
    const dedupedResults = exactWindow.results;
    // The scoped response's own total is the EXACT distinct count for its scope
    // — post-dedup and post-exclude, both applied by the daemon — so it is a
    // trustworthy floor for a capped read, UNLESS this side dropped rows the
    // daemon counted (foreign-worktree paths). Summing the responses, the
    // original behaviour, counted the overlapping branch scopes twice.
    const scopedTotal = exactWindow.droppedLocally > 0 ? 0 : exactWindow.scopedTotal;
    const results = dedupedResults.slice(offset, offset + limit);
    // is_test parity with the semantic path (which reads the Qdrant ingest
    // tags): FTS hits carry none, so read the daemon's verdict back from
    // tracked_files by absolute path. Best-effort, project scope only.
    if (tenantId) {
      // One lookup, three fields: `is_test` (parity with the semantic path's
      // ingest tags) plus `relative_path` and `language`, which a semantic hit
      // has always carried and a keyword hit silently lacked — an agent that read
      // `relative_path` got nothing the moment it passed `exact: true`.
      const annotations = lookupFileAnnotations(
        stateManager,
        tenantId,
        results
          .map((r) => r.metadata['file_path'] as string | undefined)
          .filter((p): p is string => typeof p === 'string' && p !== '')
      );
      for (const r of results) {
        const fp = r.metadata['file_path'] as string | undefined;
        if (!fp) continue;
        const annotation = annotations.get(fp);
        if (!annotation) continue;
        if (annotation.isTest === true) r.is_test = true;
        r.metadata['relative_path'] = annotation.relativePath;
        if (annotation.language) r.metadata['language'] = annotation.language;
      }
    }
    // Exact when nothing was truncated; otherwise the best provable FLOOR — never
    // an overstatement, which is the direction that sizes work that does not exist.
    const moreUpstream = responses.some((response) => response.truncated);
    const total = moreUpstream
      ? Math.max(offset + results.length, dedupedResults.length, scopedTotal)
      : dedupedResults.length;

    stateManager.updateSearchEvent(eventId, {
      resultCount: results.length,
      latencyMs: Date.now() - startTime,
    });
    // Collapse the per-hit `branch` metadata via the shared helper — the FTS
    // surface returns the full `file_metadata.branches` list, a ~60-name dump
    // per hit in a many-branch repo (field feedback 2026-08-10; parity with
    // grep/semantic). `requestedBranch` is undefined on a branch:"*" sweep or
    // after a widen, so those keep the disambiguating branch; a concrete read
    // drops the redundant.
    collapseResultBranchFields(results, requestedBranch);
    const effectiveScope: SearchScope = options.scope ?? 'project';
    const successResponse: SearchResponse = {
      results,
      total,
      query: options.query,
      mode: 'keyword',
      scope: effectiveScope,
      collections_searched: [PROJECTS_COLLECTION],
    };
    // More remain when the fetched list already runs past this page OR the
    // daemon itself holds more. The second clause was missing: the fetch stops
    // at the page end, so "the list runs past the page" was never true and the
    // caller was never told there was a next page.
    if (results.length > 0 && (dedupedResults.length > offset + limit || moreUpstream))
      successResponse.next_offset = offset + results.length;
    // A specific diagnosis (path filter excluded everything / branch has no
    // indexed content) is more useful than the generic scope-opt-in hint — same
    // shared probes grep uses (CLAUDE.md shared-behavior rule). Only on a
    // project-scoped, still-empty result.
    const diagnosis =
      dedupedResults.length === 0 && tenantId && !widenedAllExcluded
        ? await diagnoseEmptyResult({
            tenantId,
            // Exact search always matches a literal substring — a metacharacter
            // in the query is the likeliest cause of a zero. No regex knob here,
            // so point at grep.
            literalPattern: options.query,
            regexRetryHint:
              'Exact search matches literal substrings only — use the grep tool with regex:true.',
            branch: options.branch,
            pathGlob: options.pathGlob,
            pathExclude: options.pathExclude,
            searchDbReader,
            countWithoutPathFilter: async () => {
              // Drop BOTH path filters (delete, not `= undefined`, for
              // exactOptionalPropertyTypes) and cap the probe. The exclude now
              // travels to the daemon, so leaving it here would filter the very
              // scope this probe exists to measure unfiltered.
              const probeOptions: SearchOptions = {
                ...options,
                limit: EMPTY_DIAGNOSIS_PROBE_LIMIT,
              };
              delete probeOptions.pathGlob;
              delete probeOptions.pathExclude;
              const probe = await daemonClient.textSearch(
                buildExactSearchRequest(probeOptions, tenantId)
              );
              // No pathExclude post-filter either — probe the unfiltered scope.
              return dedupeExactResults(mapExactResults(probe.matches)).length;
            },
            // Exact search always runs case-sensitively, so the case probe is
            // always meaningful here: same pattern + path filters, case
            // flipped, any branch (the auto-widen above already proved the
            // case-sensitive form absent everywhere).
            probeCaseInsensitive: async () => {
              const probeOptions: SearchOptions = {
                ...options,
                branch: '*',
                limit: EMPTY_DIAGNOSIS_PROBE_LIMIT,
              };
              const probe = await daemonClient.textSearch(
                buildExactSearchRequest(probeOptions, tenantId, false)
              );
              const deduped = filterResultsByPathExclude(
                dedupeExactResults(mapExactResults(probe.matches)),
                options.pathExclude,
                options.pathGlob
              );
              const first = deduped[0];
              return {
                count: deduped.length,
                ...(first
                  ? {
                      sample: {
                        file: scalarText(first.metadata['file_path']) ?? first.id,
                        content: first.content,
                      },
                    }
                  : {}),
              };
            },
            caseRetryHint:
              'Exact search is always case-sensitive — rerun via the grep tool with caseSensitive:false.',
          })
        : undefined;
    // Branch-widen owns its hint for BOTH sub-cases, so a misleading "results
    // may be from another branch" never appears on an empty set: when the widened
    // hits were all removed by `pathExclude`, say THAT instead. Only when the
    // widen did NOT fire do we fall through to the shared diagnosis — whose
    // probes are scoped to the requested branch and would be inaccurate here
    // (the pattern WAS found cross-branch; it was just filtered out).
    if (branchWidened && requestedBranch) {
      successResponse.hint = `No exact matches on branch "${requestedBranch}" — widened to all branches; results may be from another indexed branch.`;
      if (widenedWithheld > 0) {
        successResponse.hint += ` ${withheldNote(widenedWithheld, requestedBranch)}`;
      }
    } else if (widenedWithheld > 0 && requestedBranch) {
      successResponse.hint = withheldNote(widenedWithheld, requestedBranch);
    } else if (widenedAllExcluded) {
      successResponse.hint = `Matches exist on other branches but were all removed by pathExclude "${options.pathExclude}" — drop or adjust it to see them.`;
    } else if (diagnosis) {
      successResponse.hint = diagnosis;
    } else if (dedupedResults.length === 0 && tenantId) {
      // Project-scoped miss. Do NOT auto-search other repos (that would cross the
      // tenant data boundary silently). Lead with the far more likely local cause
      // — the index trailing recent commits — before offering the cross-repo
      // opt-in (field feedback 2026-07-28; wording shared with grep via indexLagCaveat).
      const progress = await fetchIndexingProgress(daemonClient, tenantId);
      successResponse.hint = `No exact matches for "${options.query}" in the current project — the literal may be genuinely absent. ${indexLagCaveat(progress)} If it is truly absent here, it may live in another indexed repository — pass scope:"all" to search across every repository (opt-in; this crosses project boundaries). For a concept rather than a literal, use the search tool (semantic).`;
    } else if (dedupedResults.length === 0) {
      successResponse.hint = `No exact matches for "${options.query}" in any indexed project. If you are looking for a concept rather than a literal string, use the search tool (semantic); otherwise broaden it or drop filters. Retrying the same query verbatim returns the same empty result.`;
    }
    if (dedupedResults.length === 0) {
      // A literal multi-token miss is often a spacing / type-annotation mismatch,
      // not a true absence. exact mode has no regex — point at grep for that.
      const ws = whitespaceSensitivityHint(options.query, false);
      if (ws) successResponse.hint = successResponse.hint ? `${successResponse.hint} ${ws}` : ws;
    }
    await attachIndexingProgress(successResponse, daemonClient, effectiveScope, tenantId);
    return successResponse;
  } catch (error) {
    stateManager.updateSearchEvent(eventId, {
      resultCount: 0,
      latencyMs: Date.now() - startTime,
      outcome: 'error',
    });
    // Don't attach indexing on the error path: the daemon just failed
    // a different RPC, so the cached probe is unlikely to be fresh.
    return {
      results: [],
      total: 0,
      query: options.query,
      mode: 'keyword',
      scope: options.scope ?? 'project',
      collections_searched: [],
      status: 'uncertain',
      status_reason: `Exact search failed: ${error instanceof Error ? error.message : 'unknown error'}`,
    };
  }
}
