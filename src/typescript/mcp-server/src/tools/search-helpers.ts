/**
 * Search tool helper functions — phase-level operations extracted from SearchTool.
 *
 * Each function corresponds to one phase of the hybrid search pipeline:
 *   resolveProjectContext  → project/instance disambiguation
 *   logSearchEventPre      → pre-execution telemetry
 *   generateEmbeddings     → dense + sparse vector generation
 *   searchAllCollections   → per-collection fan-out
 *   finalizeResults        → RRF fusion, context expansion, telemetry update
 */

import { QdrantClient } from '@qdrant/js-client-rest';
import type { DaemonClient } from '../clients/daemon-client.js';
import type { SqliteStateManager } from '../clients/sqlite-state-manager.js';
import type { ProjectDetector } from '../utils/project-detector.js';
import type {
  IndexingProgress,
  SearchMode,
  SearchScope,
  SearchOptions,
  SearchResponse,
  SearchResult,
  FilterParams,
  SearchCollectionParams,
  RerankOutcome,
} from './search-types.js';
import {
  PROJECTS_COLLECTION,
  SCRATCHPAD_COLLECTION,
  tuningFromEnv,
  rerankEnabledByDefault,
  resolveDerankConfig,
} from './search-types.js';
import { recordCacheLookup, recordMulticloneSearch } from '../telemetry/metrics.js';
import { buildFilter } from './search-filters.js';
import { dedupeIdenticalBodies } from './search-shaping.js';
import { filterResultsByPathExclude, applyPathDerank } from './search-path-filters.js';
import { helpRef } from './help-topics.js';
import {
  searchCollection,
  applyRRFFusion,
  resultFileKey,
  expandParentContext,
  fallbackSearch,
} from './search-qdrant.js';
import { expandGraphContext } from './search-graph-context.js';
import { logDebug } from '../utils/logger.js';
import { matchesPathInclude } from '../utils/path-glob.js';
import {
  collapseResultBranchFields,
  concreteBranchFilter,
  dropFallbackDuplicatesByPath,
  resolveEffectiveBranch,
  resolveProjectIdentity,
} from './branch-scope.js';
import { admitFallbackEntries } from './fallback-guard.js';
import { indexStaleWarning } from './index-staleness.js';
import { checkoutLagOf, checkoutStaleWarning } from './checkout-staleness.js';
import { FIELD_BASE_POINT, FIELD_BRANCH, FIELD_TENANT_ID } from '../common/native-bridge.js';

/**
 * Refusal response for a project-scoped search whose tenant cannot be resolved.
 *
 * `buildProjectCondition` drops the `tenant_id` filter when `scope === 'project'`
 * but the projectId is undefined — so proceeding would run an UNFILTERED query
 * that silently returns another repo's code (a cross-tenant read). Instead we
 * refuse, mirroring the same guard the other read tools already have: grep
 * ("Could not detect the project…"), search_exact (F-004), retrieve (F-011/F-002),
 * list, and graph. A project-scoped search never falls back to all tenants.
 *
 * `problem` replaces the generic wording when the caller DID name a project and
 * the registry does not hold that id.
 */
export function unresolvedProjectResponse(
  query: string,
  mode: SearchMode,
  scope: SearchScope,
  problem?: string
): SearchResponse {
  return {
    results: [],
    total: 0,
    query,
    mode,
    scope,
    collections_searched: [],
    status: 'uncertain',
    status_reason:
      problem ??
      'Project scope requested but no project could be resolved from this request. A ' +
        'project-scoped search does NOT fall back to searching every indexed project — that ' +
        "would cross tenant boundaries silently and surface another repo's code. Pass `cwd` " +
        '(your absolute working directory, so the project auto-detects) or `projectId` explicitly, ' +
        'or set `scope: "all"` to search across every repository on purpose.',
    hint:
      problem ??
      `No project resolved — pass \`cwd\` or \`projectId\`. A project-scoped search will not silently search other repos. See ${helpRef('http')}.`,
  };
}

/** Maximum active base_points we still attach as a Qdrant filter. Above
 * this the filter clause would blow past server-side limits; we instead
 * surface a degradation flag so the caller reports it explicitly. */
const BASE_POINTS_FILTER_CAP = 500;

/** Cache TTL for the per-search indexing-progress probe. Short enough that
 *  long-running indexing operations show drain progress within a few hits;
 *  long enough that a burst of searches doesn't fan out to gRPC each time. */
const INDEXING_PROGRESS_CACHE_TTL_MS = 1500;

interface IndexingProgressCacheEntry {
  value: IndexingProgress | null;
  fetchedAt: number;
}

/** Module-level cache keyed by tenant_id. The MCP server is long-lived;
 *  cache survives across tool invocations. Never grows unbounded — one
 *  entry per active project, and projects are O(few). */
const indexingProgressCache = new Map<string, IndexingProgressCacheEntry>();

/**
 * Fetch indexing progress for `projectId`, with a short in-memory cache.
 *
 * Returns `null` when the daemon call fails or the project is unknown —
 * callers should treat that as "no signal" and omit the `indexing` block
 * rather than guess. When the queue is fully drained, the daemon reports
 * `pending = in_progress = failed = 0` and we still return the block so
 * callers can render "100% indexed" without an ambiguous absence.
 */
export async function fetchIndexingProgress(
  daemonClient: DaemonClient,
  projectId: string
): Promise<IndexingProgress | null> {
  const now = Date.now();
  const cached = indexingProgressCache.get(projectId);
  const hit = cached !== undefined && now - cached.fetchedAt < INDEXING_PROGRESS_CACHE_TTL_MS;
  recordCacheLookup('indexing_progress', hit);
  if (hit) return cached.value;
  try {
    const status = await daemonClient.getProjectStatus({ project_id: projectId });
    if (!status.found) {
      indexingProgressCache.set(projectId, { value: null, fetchedAt: now });
      return null;
    }
    const value: IndexingProgress = {
      pending: status.pending_count ?? 0,
      in_progress: status.in_progress_count ?? 0,
      failed: status.failed_count ?? 0,
      done: status.done_count ?? 0,
      total: status.total_count ?? 0,
      percent: status.percent_complete ?? 100,
    };
    // ETA is optional — only attach when the daemon actually provided
    // one. Skipping it preserves the "warming up" semantic for callers.
    if (typeof status.eta_seconds === 'number') {
      value.eta_seconds = status.eta_seconds;
    }
    if (typeof status.oldest_pending_age_seconds === 'number') {
      value.oldest_pending_age_seconds = status.oldest_pending_age_seconds;
    }
    // Only a lagging checkout is worth the bytes on every response.
    const lag = checkoutLagOf(status);
    if (lag !== undefined && lag.behind > 0) value.checkout_lag = lag;
    indexingProgressCache.set(projectId, { value, fetchedAt: now });
    return value;
  } catch (err) {
    logDebug('Indexing progress probe failed; omitting block', {
      project_id: projectId,
      error: err instanceof Error ? err.message : String(err),
    });
    indexingProgressCache.set(projectId, { value: null, fetchedAt: now });
    return null;
  }
}

/** Attach the indexing block to a SearchResponse when scope=project and we
 *  have a tenant, plus the stale-index warning when the project's oldest
 *  queued change has waited past the threshold (no extra daemon call: it
 *  reads the same progress). No-op otherwise. Safe to call on every exit path. */
export async function attachIndexingProgress(
  response: SearchResponse,
  daemonClient: DaemonClient,
  scope: SearchScope,
  projectId: string | undefined
): Promise<void> {
  if (scope !== 'project' || !projectId) return;
  const progress = await fetchIndexingProgress(daemonClient, projectId);
  if (progress) {
    // The lag only feeds `checkout_stale` below, which carries it when it
    // matters; the indexing block does not repeat it on every response.
    const shown: IndexingProgress = { ...progress };
    delete shown.checkout_lag;
    response.indexing = shown;
  }
  const stale = indexStaleWarning(progress);
  if (stale) response.index_stale = stale;
  const checkoutStale = checkoutStaleWarning(progress);
  if (checkoutStale) response.checkout_stale = checkoutStale;
}

/** Resolution outcome for project-scoped search context.
 *
 * `basePointsDegraded` (F-014) surfaces the case where the active
 * base-point set exceeds {@link BASE_POINTS_FILTER_CAP}. Pre-fix the
 * filter was silently dropped (worktree/instance isolation broadened
 * to the whole tenant). The flag lets the caller report `status:
 * 'uncertain'` with an explicit `status_reason` instead. */
export interface ProjectContextResolution {
  currentProjectId: string | undefined;
  currentBranch: string | undefined;
  basePoints: string[] | undefined;
  /** True when active base-point count exceeds the filter cap. */
  basePointsDegraded?: boolean;
  /** Active base-point count when degraded — useful for the caller's
   *  `status_reason` message. */
  basePointsActiveCount?: number;
  /** Why the explicit `projectId` resolved to nothing, when it did. */
  projectProblem?: string;
}

/** Resolve current project ID and base_points for instance-aware filtering. */
export async function resolveProjectContext(
  projectId: string | undefined,
  scope: SearchScope,
  projectDetector: ProjectDetector,
  stateManager: SqliteStateManager
): Promise<ProjectContextResolution> {
  let currentProjectId = projectId;
  let projectPath: string | undefined;
  let projectProblem: string | undefined;
  if (scope === 'project') {
    const identity = await resolveProjectIdentity(
      projectDetector,
      currentProjectId,
      true,
      stateManager
    );
    currentProjectId = identity.projectId;
    projectPath = identity.projectPath;
    projectProblem = identity.problem;
  }

  const currentBranch = resolveEffectiveBranch({
    explicitBranch: undefined,
    scope,
    projectId: currentProjectId,
    projectPath,
  });

  let basePoints: string[] | undefined;
  let basePointsDegraded = false;
  let basePointsActiveCount: number | undefined;
  if (currentProjectId && scope === 'project') {
    const watchFolderId = stateManager.getWatchFolderIdByTenantId(currentProjectId);
    if (watchFolderId) {
      // base_point narrowing only disambiguates *instances* — i.e. multiple
      // independent CLONES of the same project sharing one tenant_id. Linked
      // worktrees are excluded (see `countCloneInstancesByTenantId`): git keeps
      // each worktree on its own branch, so the tenant+branch filter already
      // isolates them and base_point narrowing between them is redundant. With
      // a single clone the tenant filter alone isolates results, so enumerating
      // one base_point per tracked file (which never scales past the cap on a
      // real repo) buys nothing and would falsely report `status: uncertain` on
      // every project search. Only pay the cost — and only flag degradation —
      // when there genuinely are 2+ clones.
      const cloneCount = stateManager.countCloneInstancesByTenantId(currentProjectId);
      if (cloneCount > 1) {
        const points = stateManager.getActiveBasePoints(watchFolderId, false);
        if (points.length > 0 && points.length <= BASE_POINTS_FILTER_CAP) {
          basePoints = points;
        } else if (points.length > BASE_POINTS_FILTER_CAP) {
          // Genuine multi-clone ambiguity that exceeds the filter cap: we
          // cannot enumerate every base_point, so instance isolation is
          // unavailable. Surface it so the caller reports it explicitly.
          basePointsDegraded = true;
          basePointsActiveCount = points.length;
        }
        // #3 observability: count every genuine multi-clone search, labelled by
        // whether it degraded. If `{degraded="true"}` never fires in practice,
        // the server-side `watch_folders[]` filter (the "proper half") is moot.
        recordMulticloneSearch(basePointsDegraded);
      }
    }
  }
  const result: ProjectContextResolution = { currentProjectId, currentBranch, basePoints };
  if (projectProblem) result.projectProblem = projectProblem;
  if (basePointsDegraded) {
    result.basePointsDegraded = true;
    if (basePointsActiveCount !== undefined) {
      result.basePointsActiveCount = basePointsActiveCount;
    }
  }
  return result;
}

/** Log the pre-execution search event. */
export function logSearchEventPre(
  stateManager: SqliteStateManager,
  eventId: string,
  projectId: string | undefined,
  query: string,
  limit: number,
  opts: {
    collection?: string | undefined;
    scope: SearchScope;
    branch?: string | undefined;
    fileType?: string | undefined;
    libraryName?: string | undefined;
    tag?: string | undefined;
    pathGlob?: string | undefined;
    pathExclude?: string | undefined;
    excludeTests?: boolean | undefined;
    actor?: string | undefined;
  }
): void {
  stateManager.logSearchEvent({
    id: eventId,
    projectId,
    actor: opts.actor ?? 'claude',
    tool: 'mcp_qdrant',
    op: 'search',
    queryText: query,
    filters: {
      collection: opts.collection || undefined,
      scope: opts.scope !== 'project' ? opts.scope : undefined,
      branch: opts.branch || undefined,
      file_type: opts.fileType || undefined,
      library_name: opts.libraryName || undefined,
      tag: opts.tag || undefined,
      path_glob: opts.pathGlob,
      path_exclude: opts.pathExclude,
      exclude_tests: opts.excludeTests ? true : undefined,
    },
    topK: limit,
  });
}

/**
 * Pick the collection whose persisted lexicon resolves query-side sparse
 * terms. 'projects' wins when present since that is where hybrid code
 * search matters. Shared by the main-query embedding AND tag expansion
 * (`expandSparseWithTags`) so both vectors resolve term ids against the
 * SAME vocabulary — merging vectors from different lexicons would mix
 * unrelated term ids silently.
 */
export function resolveSparseCollection(collectionsToSearch: string[]): string {
  return collectionsToSearch.includes('projects')
    ? 'projects'
    : (collectionsToSearch[0] ?? 'projects');
}

/** Generate dense and sparse embeddings. Returns `{ fallback }` on daemon error. */
export async function generateEmbeddings(
  daemonClient: DaemonClient,
  qdrantClient: QdrantClient,
  query: string,
  mode: SearchMode,
  options: SearchOptions,
  collectionsToSearch: string[],
  fallbackContext: { currentProjectId: string | undefined; basePoints: string[] | undefined }
): Promise<
  | { denseEmbedding: number[] | undefined; sparseVector: Record<number, number> | undefined }
  | { fallback: SearchResponse }
> {
  let denseEmbedding: number[] | undefined;
  let sparseVector: Record<number, number> | undefined;
  try {
    if (mode === 'hybrid' || mode === 'semantic') {
      const r = await daemonClient.embedText({ text: query });
      if (r.success) denseEmbedding = r.embedding;
    }
    if (mode === 'hybrid' || mode === 'keyword') {
      // The daemon resolves sparse terms against the per-collection lexicon
      // vocabulary — the same term ids stored in the Qdrant sparse vectors.
      const sparseCollection = resolveSparseCollection(collectionsToSearch);
      const r = await daemonClient.generateSparseVector({
        text: query,
        collection: sparseCollection,
      });
      if (r.success) sparseVector = r.indices_values;
    }
  } catch {
    return {
      fallback: await fallbackSearch(qdrantClient, options, collectionsToSearch, fallbackContext),
    };
  }
  return { denseEmbedding, sparseVector };
}

export interface SearchAllCollectionsParams {
  stateManager: SqliteStateManager;
  collectionsToSearch: string[];
  scope: SearchScope;
  currentProjectId: string | undefined;
  basePoints: string[] | undefined;
  branch: string | undefined;
  fallbackBranch: string | undefined;
  fileType: string | undefined;
  libraryName: string | undefined;
  tag: string | undefined;
  tags: string[] | undefined;
  options: SearchOptions;
  mode: SearchMode;
  denseEmbedding: number[] | undefined;
  sparseVector: Record<number, number> | undefined;
  limit: number;
  scoreThreshold: number;
}

const SUPPLEMENTAL_SYMBOL_LIMIT = 8;
const SUPPLEMENTAL_SYMBOL_SCORE = 1.2;

function unique(values: Iterable<string | undefined>): string[] {
  return Array.from(new Set(Array.from(values).filter((v): v is string => Boolean(v))));
}

function normalizeNeedle(value: string): string {
  return value
    .trim()
    .replace(/[_\s]+/g, '-')
    .replace(/-+/g, '-')
    .toLowerCase();
}

function isDistinctiveIdentifier(token: string): boolean {
  if (token.includes('_')) return true;
  return token.length >= 8 && /[a-z][A-Z]/.test(token);
}

function addConceptualSupplementalNeedles(query: string, needles: Set<string>): void {
  const tokens = queryContentTokens(query);
  const has = (token: string): boolean => tokens.includes(token);
  const starts = (prefix: string): boolean => tokens.some((token) => token.startsWith(prefix));

  if (
    (has('rrf') || (has('reciprocal') && has('rank') && has('fusion'))) &&
    has('dense') &&
    has('sparse')
  ) {
    needles.add('applyRRFFusion');
    needles.add('search-qdrant.ts');
  }
  if (has('search') && has('branch') && starts('filter')) {
    needles.add('search-filters.ts');
  }
  if (has('rules') && has('tenant') && (has('scope') || has('project'))) {
    needles.add('tools/rules.ts');
  }
  if (has('queue') && has('throughput') && (has('metrics') || has('daemon') || starts('measur'))) {
    needles.add('unified_queue_processor/metrics.rs');
  }
}

export function extractSupplementalNeedles(query: string): string[] {
  const rawIdentifiers = query.match(/[A-Za-z_$][A-Za-z0-9_$]*(?:[._-][A-Za-z0-9_$]+)*/g) ?? [];
  const needles = new Set<string>();
  for (const token of rawIdentifiers) {
    if (token.length < 4) continue;
    if (isDistinctiveIdentifier(token)) {
      needles.add(token);
      needles.add(normalizeNeedle(token));
    }
  }
  addConceptualSupplementalNeedles(query, needles);

  return unique(needles).slice(0, SUPPLEMENTAL_SYMBOL_LIMIT);
}

function qdrantPointId(pointId: string): string {
  if (/^[0-9a-f]{32}$/i.test(pointId)) {
    return `${pointId.slice(0, 8)}-${pointId.slice(8, 12)}-${pointId.slice(12, 16)}-${pointId.slice(16, 20)}-${pointId.slice(20)}`;
  }
  return pointId;
}

/** True when a point's `branch` payload covers `branch`. Post-#124 the payload
 * is an ARRAY of branch names (one Qdrant point shared across branches), so a
 * scalar `!==` against the effective branch is ALWAYS true and silently drops
 * every point. Older points (pre-reembed) may still carry a scalar string, so
 * accept both shapes. */
function branchPayloadCovers(value: unknown, branch: string): boolean {
  if (Array.isArray(value)) return value.includes(branch);
  return value === branch;
}

/**
 * Scope-guard for supplemental symbol candidates. The candidate point ids come
 * from the SQLite `qdrant_chunks` mirror, which (a) is filtered only by
 * watch_folder + needle and (b) is known to drift from Qdrant. Re-check each
 * retrieved point's payload against the SAME scope the normal search path
 * enforces — tenant, concrete branch (mirroring `buildBranchCondition`), and
 * active base_points (multi-clone disambiguation) — so a symbol match can never
 * surface a chunk from another branch or another clone of the project. Qdrant
 * payload is the source of truth here, not the drifting mirror.
 *
 * Exported for unit testing.
 */
export function filterSupplementalPointsToScope<
  T extends { payload?: Record<string, unknown> | null },
>(
  points: T[],
  scope: {
    tenantId: string | undefined;
    branch: string | undefined;
    fallbackBranch?: string | undefined;
    basePoints: string[] | undefined;
  }
): T[] {
  const effectiveBranch = concreteBranchFilter(scope.branch);
  const fallbackBranch = concreteBranchFilter(scope.fallbackBranch);
  const basePoints =
    scope.basePoints && scope.basePoints.length > 0 ? new Set(scope.basePoints) : undefined;
  return points.filter((point) => {
    const payload = point.payload ?? {};
    if (scope.tenantId !== undefined && payload[FIELD_TENANT_ID] !== scope.tenantId) {
      return false;
    }
    if (effectiveBranch !== undefined) {
      const branchPayload = payload[FIELD_BRANCH];
      const coversEffective = branchPayloadCovers(branchPayload, effectiveBranch);
      const coversFallback =
        fallbackBranch !== undefined && branchPayloadCovers(branchPayload, fallbackBranch);
      if (!coversEffective && !coversFallback) return false;
    }
    if (basePoints !== undefined) {
      const basePoint = payload[FIELD_BASE_POINT];
      if (typeof basePoint !== 'string' || !basePoints.has(basePoint)) {
        return false;
      }
    }
    return true;
  });
}

async function searchSupplementalSymbolCandidates(
  qdrantClient: QdrantClient,
  coll: string,
  params: SearchAllCollectionsParams
): Promise<SearchResult[]> {
  if (process.env['WQM_SUPPLEMENTAL_SYMBOLS'] === '0') return [];
  if (coll !== PROJECTS_COLLECTION || !params.currentProjectId) return [];
  const needles = extractSupplementalNeedles(params.options.query);
  if (needles.length === 0) return [];
  if (!params.stateManager.isConnected()) return [];
  const watchFolderId = params.stateManager.getWatchFolderIdByTenantId(params.currentProjectId);
  if (!watchFolderId) return [];

  const effectiveBranch = concreteBranchFilter(params.branch);
  const fallbackBranch = concreteBranchFilter(params.fallbackBranch);
  const branches = unique([effectiveBranch, fallbackBranch]);
  const candidates = params.stateManager.listChunkCandidates({
    watchFolderId,
    needles,
    ...(params.fileType ? { fileType: params.fileType } : {}),
    ...(branches.length > 0 ? { branches } : {}),
    limit: SUPPLEMENTAL_SYMBOL_LIMIT,
  });
  if (candidates.data.length === 0) return [];

  try {
    const points = await qdrantClient.retrieve(coll, {
      ids: candidates.data.map((candidate) => qdrantPointId(candidate.pointId)),
      with_payload: true,
    });
    // Candidate ids come from the SQLite mirror (watch_folder + needle only,
    // and known to drift); re-verify each point's payload against the caller's
    // full scope so a match can't leak across branches or clones.
    const scopedPoints = filterSupplementalPointsToScope(points, {
      tenantId: params.currentProjectId,
      branch: params.branch,
      fallbackBranch: params.fallbackBranch,
      basePoints: params.basePoints,
    });
    return scopedPoints.map((point, index) => ({
      id: String(point.id),
      score: SUPPLEMENTAL_SYMBOL_SCORE - index * 0.001,
      collection: coll,
      content: (point.payload?.['content'] as string) ?? '',
      metadata: {
        ...point.payload,
        _search_type: 'keyword',
        _supplemental_symbol_match: true,
      },
    }));
  } catch {
    return [];
  }
}

/** Build SearchCollectionParams for one collection in a fan-out search. */
function buildCollectionSearchParams(
  coll: string,
  params: SearchAllCollectionsParams
): SearchCollectionParams {
  const filterParams: FilterParams = {
    collection: coll,
    scope: params.scope,
    projectId: params.currentProjectId,
    branch: params.branch,
    fallbackBranch: params.fallbackBranch,
    fileType: params.fileType,
    libraryName: params.libraryName,
    tag: params.tag,
    tags: params.tags,
    pathGlob: params.options.pathGlob,
    component: params.options.component,
    basePoints: coll === PROJECTS_COLLECTION ? params.basePoints : undefined,
    excludeTests: params.options.excludeTests,
  };
  return {
    collection: coll,
    mode: params.mode,
    denseEmbedding: params.denseEmbedding,
    sparseVector: params.sparseVector,
    filter: buildFilter(filterParams),
    // Fetch a wider candidate pool than we return: the path-relevance
    // re-rank and same-file dedup both reach past the first `limit` cosine
    // hits, so a precisely-named file ranked ~30th by raw similarity can
    // still be promoted into the top-k.
    limit: params.limit * 5,
    scoreThreshold: params.scoreThreshold,
  };
}

/** Search all target collections and collect results, tolerating partial failures. */
export async function searchAllCollections(
  qdrantClient: QdrantClient,
  params: SearchAllCollectionsParams
): Promise<{
  allResults: SearchResult[];
  status: 'ok' | 'uncertain';
  statusReason: string | undefined;
}> {
  const allResults: SearchResult[] = [];
  let status: 'ok' | 'uncertain' = 'ok';
  let statusReason: string | undefined;

  for (const coll of params.collectionsToSearch) {
    try {
      allResults.push(
        ...(await searchCollection(qdrantClient, buildCollectionSearchParams(coll, params)))
      );
      allResults.push(...(await searchSupplementalSymbolCandidates(qdrantClient, coll, params)));
    } catch (error) {
      status = 'uncertain';
      statusReason = `Some collections unavailable: ${error instanceof Error ? error.message : 'unknown'}`;
    }
  }
  return { allResults, status, statusReason };
}

/** Max scratchpad notes appended by the project-memory recall lane. Small by
 *  design: the lane is a recall nudge, not a primary result set — it must never
 *  crowd code hits or inflate the response. */
export const SCRATCHPAD_LANE_LIMIT = 3;

/** Env var that sets the DEPLOYMENT default of the scratchpad recall lane.
 *  `0` turns the lane off unless a call passes `includeScratchpad:true`. */
export const SCRATCHPAD_LANE_ENV = 'WQM_SEARCH_SCRATCHPAD_LANE';

/**
 * Whether the recall lane runs for this call. An explicit per-call
 * `includeScratchpad` always wins; otherwise the deployment default applies
 * (on, unless `WQM_SEARCH_SCRATCHPAD_LANE=0`).
 *
 * Why a deployment knob: the lane feeds notes agents WROTE back into every
 * project-scoped search. That is the point of it for an interactive session,
 * and a contamination channel for any measurement that runs the same task more
 * than once — run N stores what it learned, run N+1 is handed it. A benchmark
 * cannot rely on every agent remembering to pass `includeScratchpad:false`, so
 * the deployment has to be able to turn the lane off for everyone.
 */
export function scratchpadLaneEnabled(
  includeScratchpad: boolean | undefined,
  env: Record<string, string | undefined> = process.env
): boolean {
  if (includeScratchpad !== undefined) return includeScratchpad;
  return (env[SCRATCHPAD_LANE_ENV] ?? '').trim() !== '0';
}

/**
 * Project-memory recall lane: a small, tenant-filtered scratchpad query whose
 * hits are appended AFTER the code results so notes never displace code in the
 * ranked top-k. Reuses the embeddings already computed for the main search.
 *
 * Best-effort and self-contained: any failure (including an absent/empty
 * scratchpad collection) degrades to `[]` so it never marks the main search
 * `uncertain` or throws. Tenant scoping comes from `buildFilter` with
 * scope='project' + projectId; results self-label via `SearchResult.collection`.
 */
export async function searchScratchpadLane(
  qdrantClient: QdrantClient,
  params: {
    projectId: string;
    mode: SearchMode;
    denseEmbedding: number[] | undefined;
    sparseVector: Record<number, number> | undefined;
    scoreThreshold: number;
  }
): Promise<SearchResult[]> {
  const filterParams: FilterParams = {
    collection: SCRATCHPAD_COLLECTION,
    scope: 'project',
    projectId: params.projectId,
    branch: undefined,
    fallbackBranch: undefined,
    fileType: undefined,
    libraryName: undefined,
    tag: undefined,
    tags: undefined,
    pathGlob: undefined,
    component: undefined,
    basePoints: undefined,
  };
  try {
    const hits = await searchCollection(qdrantClient, {
      collection: SCRATCHPAD_COLLECTION,
      mode: params.mode,
      denseEmbedding: params.denseEmbedding,
      sparseVector: params.sparseVector,
      filter: buildFilter(filterParams),
      limit: SCRATCHPAD_LANE_LIMIT,
      scoreThreshold: params.scoreThreshold,
    });
    // searchCollection concatenates the dense + sparse legs WITHOUT fusion, so
    // in hybrid mode the same note arrives twice. Collapse by id (keep the
    // better score) and cap — the lane is a small recall nudge, not a ranked
    // result set, so a coarse score max across legs is sufficient here.
    const byId = new Map<string, SearchResult>();
    for (const h of hits) {
      const existing = byId.get(h.id);
      if (!existing || h.score > existing.score) byId.set(h.id, h);
    }
    return Array.from(byId.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, SCRATCHPAD_LANE_LIMIT);
  } catch (err) {
    logDebug('Scratchpad recall lane failed; omitting', {
      project_id: params.projectId,
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

export interface FinalizeResultsParams {
  allResults: SearchResult[];
  mode: SearchMode;
  limit: number;
  options: SearchOptions;
  eventId: string;
  searchStartMs: number;
  query: string;
  scope: SearchScope;
  collectionsToSearch: string[];
  status: 'ok' | 'uncertain';
  statusReason: string | undefined;
  /** Resolved tenant_id for the current search. Drives the optional
   *  per-response `indexing` block when scope === 'project'. */
  currentProjectId: string | undefined;
  /** Project-memory recall lane hits (scope="project" only). Appended AFTER
   *  the code top-k, never fused/deduped with it. Empty when the lane is
   *  disabled, no tenant resolved, or it returned nothing. */
  scratchpadHits?: SearchResult[];
}

/** Record search telemetry and build the final SearchResponse. */
function recordAndBuildResponse(
  stateManager: SqliteStateManager,
  finalResults: SearchResult[],
  params: FinalizeResultsParams,
  searchStartMs: number
): SearchResponse {
  const latencyMs = Date.now() - searchStartMs;
  const topRefs = finalResults
    .slice(0, 5)
    .map((r) => ({ id: r.id, score: Math.round(r.score * 1000) / 1000, collection: r.collection }));
  stateManager.updateSearchEvent(params.eventId, {
    resultCount: finalResults.length,
    latencyMs,
    topResultRefs: JSON.stringify(topRefs),
  });
  const response: SearchResponse = {
    results: finalResults,
    total: finalResults.length,
    query: params.query,
    mode: params.mode,
    scope: params.scope,
    collections_searched: params.collectionsToSearch,
    status: params.status,
  };
  if (params.statusReason) response.status_reason = params.statusReason;
  return response;
}

/** Query words too generic to signal file relevance — dropped before
 * path matching so "how/where/the/search" don't inflate every result. */
const PATH_BOOST_STOPWORDS = new Set([
  'the',
  'a',
  'an',
  'is',
  'are',
  'was',
  'were',
  'how',
  'does',
  'do',
  'did',
  'where',
  'what',
  'which',
  'when',
  'who',
  'why',
  'to',
  'of',
  'in',
  'on',
  'for',
  'and',
  'or',
  'with',
  'from',
  'by',
  'that',
  'this',
  'it',
  'its',
  'as',
  'at',
  'be',
  'can',
  'we',
  'you',
  'i',
  'use',
  'used',
  'using',
  'into',
  'across',
  'ao',
  'aos',
  'com',
  'como',
  'da',
  'das',
  'de',
  'dos',
  'e',
  'em',
  'na',
  'nas',
  'no',
  'nos',
  'o',
  'onde',
  'os',
  'para',
  'por',
  'qual',
  'quais',
  'que',
  'sao',
]);

/** Multiplicative weight for the path-relevance re-rank. A result whose file
 * path/symbol contains ALL query content-words gets +50%; partial overlap
 * scales linearly. Multiplicative so it composes with any score scale
 * (raw cosine ~0.4–0.6 for semantic, RRF ~0.01–0.03 for hybrid). */
// Tunable via WQM_PATH_BOOST_ALPHA. 0.8 was tuned for MiniLM-L6 (384d, raw
// chunk text); with e5-large + path/symbol-enriched dense text the path signal
// is already inside the embedding, so the optimal boost may differ — re-tune
// against the 44-query benchmark after retrieval-side changes.
const PATH_BOOST_ALPHA = tuningFromEnv('WQM_PATH_BOOST_ALPHA', 0.8);

/** Split a string into lowercase alphanumeric tokens (path separators,
 * underscores, dashes, dots, and camelCase humps all break tokens). */
function toTokens(text: string): string[] {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

const QUERY_TOKEN_SYNONYMS: Record<string, readonly string[]> = {
  arquivo: ['file'],
  arquivos: ['file'],
  arvore: ['tree'],
  busca: ['search'],
  chave: ['key'],
  chunks: ['chunk'],
  codigo: ['code'],
  colecoes: ['collections'],
  colecao: ['collection'],
  combina: ['combine'],
  combinados: ['combine'],
  densos: ['dense'],
  deteccao: ['detect'],
  detecta: ['detect'],
  dividido: ['split'],
  escopo: ['scope'],
  esparsos: ['sparse'],
  falharam: ['failed'],
  fila: ['queue'],
  filtradas: ['filter'],
  filtrados: ['filter'],
  hibrida: ['hybrid'],
  hibrido: ['hybrid'],
  idempotencia: ['idempotency'],
  ignorar: ['ignore'],
  ignorados: ['ignore'],
  indexacao: ['indexing'],
  itens: ['items'],
  mudanca: ['change'],
  pastas: ['folders'],
  pontos: ['points'],
  projeto: ['project'],
  regras: ['rules'],
  resultados: ['results'],
  semanticos: ['semantic'],
};

/** Content words from the query, used as the path-relevance signal. */
function queryContentTokens(query: string): string[] {
  const tokens = toTokens(query).filter((t) => t.length >= 3 && !PATH_BOOST_STOPWORDS.has(t));
  const expanded: string[] = [];
  for (const token of tokens) {
    expanded.push(token, ...(QUERY_TOKEN_SYNONYMS[token] ?? []));
  }
  return [...new Set(expanded)];
}

/** Fraction of query content-words whose stem appears in the result's file
 * path or symbol name. The path is a high-precision relevance signal a human
 * reader uses first (e.g. "queue throughput metrics" → .../metrics.rs) and is
 * orthogonal to the dense/sparse legs, which over-reward content-term magnets
 * like a 2k-line config file or an adjacent subsystem. */
function pathRelevance(queryTokens: string[], result: SearchResult): number {
  if (queryTokens.length === 0) return 0;
  const path =
    (result.metadata['relative_path'] as string | undefined) ??
    (result.metadata['file_path'] as string | undefined) ??
    '';
  const symbol = (result.metadata['chunk_symbol_name'] as string | undefined) ?? '';
  const pathToks = new Set(toTokens(`${path} ${symbol}`));
  let hits = 0;
  for (const qt of queryTokens) {
    if (pathToks.has(qt)) {
      hits += 1;
      continue;
    }
    // Stem-ish containment so "metrics"~"metric", "resolution"~"resolve".
    for (const pt of pathToks) {
      if (pt.length >= 4 && qt.length >= 4 && (pt.includes(qt) || qt.includes(pt))) {
        hits += 1;
        break;
      }
    }
  }
  return hits / queryTokens.length;
}

// Tunable via WQM_SYMBOL_MATCH_BOOST (multiplier; 1.0 = OFF, the default).
// Hypothesis: when the query NAMES the chunk's own symbol, the definition
// site should outrank files that merely mention or test it ("applyRRFFusion
// implementation" ranked the test file above the defining chunk).
// MEASURED 2026-06-10 (44-query benchmark, e5-1024d index) and REFUTED:
//   1.0 (off): semantic top1 34.1 / top3 56.8 / recall 62.5 / MRR 0.46
//   1.6:                    25.0 / 54.5 / 61.4 / 0.41
//   2.0:                    25.0 / 52.3 / 61.4 / 0.40
// — even with the strict containment rule the boost regressed top-1 by 9pp
// and did not move the sym category it targets (4/6 in every run): when the
// defining chunk misses the candidate pool entirely, no post-hoc multiplier
// can rescue it, and the residual matches it does hit are mostly noise. The
// real lever for definition-site queries is POOL inclusion (e.g. a
// complementary payload-filtered lookup on chunk_symbol_name when the query
// contains an identifier), not rescoring. Knob kept for experiments.
const SYMBOL_MATCH_BOOST = tuningFromEnv('WQM_SYMBOL_MATCH_BOOST', 1.0);

// Small implementation-intent nudge: when the user explicitly asks where code
// lives, prefer source/proto/schema files and demote docs/tests that merely
// mention the same terms. Tunable because path priors are corpus-dependent.
const IMPLEMENTATION_INTENT_CODE_BOOST = tuningFromEnv(
  'WQM_IMPLEMENTATION_INTENT_CODE_BOOST',
  1.12
);
const IMPLEMENTATION_INTENT_NON_CODE_PENALTY = tuningFromEnv(
  'WQM_IMPLEMENTATION_INTENT_NON_CODE_PENALTY',
  0.86
);

const IMPLEMENTATION_INTENT_TERMS = new Set([
  'code',
  'implemented',
  'implementation',
  'implementacao',
  'codigo',
  'defined',
  'definition',
  'function',
  'method',
  'class',
  'command',
  'provider',
  'schema',
  'service',
]);

const CODE_PATH_PREFIX_RE = /^(src|app|lib|packages|crates|cmd|internal|pkg|components)\//;
const CODE_PATH_EXT_RE =
  /\.(rs|ts|tsx|js|jsx|mjs|cjs|py|go|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php|scala|sh|sql|proto)$/;
const NON_IMPL_PATH_RE =
  /(^|\/)(docs?|test|tests|__tests__|fixtures?|examples?|playwright-report|coverage)\/|\.(md|mdx|rst|txt)$|\.(test|spec)\.[^.]+$/;

/** True when the query names this result's chunk symbol: every token of the
 * symbol appears among the query's content tokens (an identifier in the query
 * tokenizes into exactly its camelCase/snake_case parts, so
 * "applyRRFFusion implementation" includes symbol applyRRFFusion).
 *
 * Precision guards (a first sweep with a lax >=4-char single-token rule
 * REGRESSED semantic top-1 36.4->20.5: every module/function literally named
 * queue, search, config got boosted on ordinary queries):
 * - multi-token symbols: full containment required, high precision since the
 *   query must spell out the compound identifier;
 * - single-token symbols: only distinctive names (>=8 chars, e.g. debouncer)
 *   qualify;
 * - pseudo-symbols (_text, _preamble) never match.
 * Exported for unit tests. */
export function symbolNamedInQuery(queryTokens: ReadonlySet<string>, symbolName: string): boolean {
  if (!symbolName || symbolName.startsWith('_')) return false;
  const symbolTokens = toTokens(symbolName);
  if (symbolTokens.length === 0) return false;
  if (symbolTokens.length === 1) {
    const only = symbolTokens[0] ?? '';
    return only.length >= 8 && queryTokens.has(only);
  }
  return symbolTokens.every((t) => queryTokens.has(t));
}

export function queryHasImplementationIntent(query: string): boolean {
  const lowered = query.toLowerCase();
  if (
    /\bimplementa(?:do|da|cao|ção|r|tion|ed)?\b|\bc[oó]digo\b|\bdefini(?:do|da|ção|cao)\b/.test(
      lowered
    )
  ) {
    return true;
  }
  if (/\b[A-Z][A-Za-z0-9]{5,}\b/.test(query) || /\b[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*\b/.test(query)) {
    return true;
  }
  const tokens = queryContentTokens(query);
  if (!tokens.some((token) => IMPLEMENTATION_INTENT_TERMS.has(token))) return false;
  return /\b(where|which|what|how|onde|qual|como)\b/.test(lowered);
}

function resultPath(result: SearchResult): string {
  return (
    (result.metadata['relative_path'] as string | undefined) ??
    (result.metadata['file_path'] as string | undefined) ??
    ''
  );
}

export function implementationIntentMultiplier(result: SearchResult): number {
  const path = resultPath(result).toLowerCase();
  const fileType = (
    (result.metadata['file_type'] as string | undefined) ??
    (result.metadata['document_type'] as string | undefined) ??
    ''
  ).toLowerCase();
  if (NON_IMPL_PATH_RE.test(path) || fileType === 'docs' || fileType === 'text') {
    return IMPLEMENTATION_INTENT_NON_CODE_PENALTY;
  }
  if (fileType === 'code' || CODE_PATH_PREFIX_RE.test(path) || CODE_PATH_EXT_RE.test(path)) {
    return IMPLEMENTATION_INTENT_CODE_BOOST;
  }
  return 1;
}

/** Re-score results in place by their path relevance to the query. */
function applyPathRelevanceBoost(results: SearchResult[], query: string): void {
  const queryTokens = queryContentTokens(query);
  if (queryTokens.length === 0) return;
  const querySet = new Set(queryTokens);
  const hasImplementationIntent = queryHasImplementationIntent(query);
  for (const result of results) {
    const rel = pathRelevance(queryTokens, result);
    if (rel > 0) result.score *= 1 + PATH_BOOST_ALPHA * rel;
    if (hasImplementationIntent) result.score *= implementationIntentMultiplier(result);
    if (SYMBOL_MATCH_BOOST !== 1) {
      const symbol = (result.metadata['chunk_symbol_name'] as string | undefined) ?? '';
      if (symbolNamedInQuery(querySet, symbol)) result.score *= SYMBOL_MATCH_BOOST;
    }
  }
}

/** Collapse multiple chunks of the same file into a single hit, keeping the
 * highest-scored chunk. Input MUST already be sorted by score descending so
 * the first occurrence per file is the best one.
 *
 * Without this, a large or repetitive file contributes several chunk-level
 * hits that each consume a top-k slot — e.g. one query returned the same
 * `watchdog.rs` four times in the top 6, crowding out other relevant files
 * and tanking recall. Dense and sparse hits from the same file also collide.
 * Identity comes from {@link resultFileKey}: the per-file `document_id`
 * (shared by every chunk of a file, stable across branches) with path/id
 * fallbacks for collections that don't carry it. Exact/FTS5 search has its
 * own line-level path and never reaches this function. */
function dedupeByFile(results: SearchResult[]): SearchResult[] {
  const seen = new Set<string>();
  const deduped: SearchResult[] = [];
  for (const result of results) {
    const key = resultFileKey(result);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(result);
  }
  return deduped;
}

/** How many top deduped candidates to send to the cross-encoder reranker.
 * Cross-encoder scoring is O(pool) CPU work, so we cap the pool — the relevant
 * file is almost always within the top ~30 of the bi-encoder + path-boost order
 * even when it isn't in the top-k. */
const RERANK_POOL = 30;

/** Default blend weight (0–1) for the cross-encoder score when reranking.
 * 1 sorts the pool purely by the reranker (legacy replace behavior); values
 * in between mix the bi-encoder + path-boost order with the reranker signal.
 * 0.10 is the measured default for the current CodeRankEmbed (768d) index
 * (2026-06-22 live A/B, 46-query golden set): semantic top1 56.5→58.7 and
 * MRR 0.69→0.70 with unchanged recall@10/top10. On that index w=0.05 was a
 * no-op on semantic (it had won on the earlier BGE-M3 index, 2026-06-13), so
 * the default was re-tuned up. Higher w trades top10/recall (esp. hybrid:
 * recall@10 −3.3pp at 0.10) for top1, so deployments can override via
 * WQM_SEARCH_RERANK_WEIGHT. Values
 * >= 0.5 consistently degrade code search; w=1 is the legacy pure-reranker
 * order and should be used only for experiments. Per-call rerankWeight wins
 * over the env default. */
const RERANK_WEIGHT = tuningFromEnv('WQM_SEARCH_RERANK_WEIGHT', 0.1);
const HIGH_RERANK_WEIGHT_WARNING_THRESHOLD = 0.5;
// Cross-encoder latency scales mostly with per-document text length. Measured
// on the 46-query benchmark: 500 chars preserved quality and cut semantic
// rerank P95 from ~102ms to ~63ms; keep env override for larger-context corpora.
const RERANK_DOCUMENT_CHARS = tuningFromEnv('WQM_RERANK_DOCUMENT_CHARS', 500);

/** Blend min-max-normalized base (RRF + path boost) and cross-encoder scores
 * for the rerank pool: `(1-w)·norm(base) + w·norm(rerank)`. `baseScores` is
 * positional (pool order); `rerankScores` maps pool index → cross-encoder
 * score; only indices present there are blended/returned. A degenerate signal
 * (all values equal) normalizes to a constant so it cancels out of the
 * ordering instead of dividing by zero. Exported for unit tests. */
export function blendPoolScores(
  baseScores: readonly number[],
  rerankScores: ReadonlyMap<number, number>,
  weight: number
): Map<number, number> {
  const w = Math.max(0, Math.min(1, weight));
  const indices = [...rerankScores.keys()].filter((i) => i >= 0 && i < baseScores.length);
  const normalizer = (values: readonly number[]): ((v: number) => number) => {
    const min = Math.min(...values);
    const span = Math.max(...values) - min;
    return span > 0 ? (v: number): number => (v - min) / span : (): number => 1;
  };
  const normBase = normalizer(indices.map((i) => baseScores[i] ?? 0));
  const normRerank = normalizer(indices.map((i) => rerankScores.get(i) ?? 0));
  const blended = new Map<number, number>();
  for (const i of indices) {
    blended.set(
      i,
      (1 - w) * normBase(baseScores[i] ?? 0) + w * normRerank(rerankScores.get(i) ?? 0)
    );
  }
  return blended;
}

/** Re-order the top candidates with the daemon's cross-encoder reranker.
 *
 * The bi-encoder (dense) + path-boost order gets a relevant file into the pool
 * but often not the top-k; a cross-encoder scores each (query, chunk) pair
 * jointly — a much stronger relevance signal. Rather than fully replacing the
 * pool order, the final score blends both signals via {@link blendPoolScores}
 * with `weight` ∈ (0,1] (1 = pure cross-encoder order). Best-effort: on any
 * daemon/model error the pre-rerank order stands (the local model also
 * lazy-loads on first call, so the first search pays a one-time warm-up).
 * Input MUST be sorted/deduped; output is the reranked pool followed by any
 * untouched tail. */
async function rerankResults(
  daemonClient: DaemonClient,
  query: string,
  results: SearchResult[],
  limit: number,
  weight: number
): Promise<{ results: SearchResult[]; outcome: RerankOutcome }> {
  if (results.length <= 1) return { results, outcome: 'skipped' };
  const poolSize = Math.min(results.length, Math.max(limit, RERANK_POOL));
  const pool = results.slice(0, poolSize);
  const documents = pool.map((r) => (r.content ?? '').slice(0, RERANK_DOCUMENT_CHARS));
  try {
    const resp = await daemonClient.rerank({ query, documents });
    if (!resp.success || resp.results.length === 0) return { results, outcome: 'failed' };
    const rerankScores = new Map<number, number>();
    for (const rr of resp.results) {
      if (rr.index < 0 || rr.index >= pool.length || rerankScores.has(rr.index)) continue;
      rerankScores.set(rr.index, rr.score);
    }
    if (rerankScores.size === 0) return { results, outcome: 'failed' };
    const blended = blendPoolScores(
      pool.map((r) => r.score),
      rerankScores,
      weight
    );
    const scored: SearchResult[] = [];
    const leftover: SearchResult[] = [];
    pool.forEach((item, index) => {
      const score = blended.get(index);
      if (score === undefined) {
        // Defensive: keep pool items the reranker didn't score so we never
        // drop a candidate.
        leftover.push(item);
        return;
      }
      // Order by the blended (rerank) signal, but KEEP `item.score` as the
      // pre-rerank similarity for display — it stays comparable across queries
      // and on the same scale as `scoreThreshold` (raw cosine), instead of the
      // min-max-normalized pool rank that forces the pool minimum to a
      // misleading 0.0. Expose the ordering signal separately as `rerankScore`.
      item.rerankScore = score;
      scored.push(item);
    });
    scored.sort((a, b) => (b.rerankScore ?? 0) - (a.rerankScore ?? 0));
    return { results: [...scored, ...leftover, ...results.slice(poolSize)], outcome: 'applied' };
  } catch (err) {
    // Fail OPEN — the search must never fail because the reranker did — but
    // never fail SILENTLY: the outcome travels on the response as
    // `pipeline.rerank`, so a degraded call is distinguishable from an exact
    // one by anyone comparing results (a benchmark, an experiment, a bisect).
    logDebug('Rerank failed; using pre-rerank order', {
      error: err instanceof Error ? err.message : String(err),
    });
    return { results, outcome: 'failed' };
  }
}

/** Fuse, sort, expand context, update event, and assemble the final response. */
function filterResultsByPathGlob(
  results: SearchResult[],
  pathGlob: string | undefined
): SearchResult[] {
  if (!pathGlob) return results;
  return results.filter((result) => {
    const relativePath =
      typeof result.metadata['relative_path'] === 'string'
        ? result.metadata['relative_path']
        : undefined;
    const filePath =
      typeof result.metadata['file_path'] === 'string' ? result.metadata['file_path'] : undefined;
    return (
      (relativePath !== undefined && matchesPathInclude(relativePath, pathGlob)) ||
      (filePath !== undefined && matchesPathInclude(filePath, pathGlob))
    );
  });
}

/** Slice one page out of the ranked result list. Pure + exported so the
 *  no-overlap property is unit-testable: paginate(ranked,0,n) and
 *  paginate(ranked,n,n) over the same list yield disjoint pages. `hasMore` is
 *  true when candidates exist beyond the window (drives `next_offset`). */
export function paginateRanked<T>(
  ranked: readonly T[],
  offset: number,
  limit: number
): { page: T[]; hasMore: boolean } {
  const start = Math.max(0, offset);
  const end = start + Math.max(0, limit);
  return { page: ranked.slice(start, end), hasMore: ranked.length > end };
}

/** Reconcile `next_offset` after the response byte budget may have dropped
 *  trailing CODE hits (P1.5 B × C). `hadNextOffset` = finalizeResults already
 *  saw more code beyond the page. Returns the next page's offset = offset + kept
 *  code hits whenever there is more to fetch (more beyond the page, OR the budget
 *  dropped code hits from this page), else undefined. Keeping it pure makes the
 *  budget×pagination interaction unit-testable without the full pipeline. */
export function reconcileNextOffset(
  offset: number,
  preCodeCount: number,
  keptCodeCount: number,
  hadNextOffset: boolean
): number | undefined {
  const codeDropped = preCodeCount - keptCodeCount;
  if (hadNextOffset || codeDropped > 0) return offset + keptCodeCount;
  return undefined;
}

export async function finalizeResults(
  qdrantClient: QdrantClient,
  daemonClient: DaemonClient,
  stateManager: SqliteStateManager,
  params: FinalizeResultsParams
): Promise<SearchResponse> {
  const includeScoped = filterResultsByPathGlob(params.allResults, params.options.pathGlob);
  // Hard per-call exclude (`pathExclude`) — drop anything under the excluded path
  // BEFORE fusion/pagination so page sizes and next_offset stay honest.
  const scopedResults = filterResultsByPathExclude(
    includeScoped,
    params.options.pathExclude,
    params.options.pathGlob
  );
  // The branch widening in `branchFilterClause` is a plain OR, so a file changed
  // on the caller's branch comes back twice — current and base-branch generation.
  // Drop the base-branch copy for any path the caller's branch already answered,
  // BEFORE fusion, so the stale generation cannot win on score and cannot shape
  // the ranking either. Same precedence `list` and the FTS lanes apply.
  const resultPath = (r: SearchResult): string | undefined =>
    (r.metadata['relative_path'] ?? r.metadata['file_path']) as string | undefined;
  // Then the trunk-only entries that survive must be ones whose trunk copy IS
  // the branch's copy — not changed between the tips, not held by the branch
  // (see fallback-guard): a file the branch deleted or changed is never filled.
  const branchScoped = await admitFallbackEntries(
    dropFallbackDuplicatesByPath(
      scopedResults,
      params.options.branch,
      params.options.fallbackBranch,
      resultPath,
      (r) => r.metadata['branch']
    ),
    params.options.fallbackGuard,
    resultPath,
    (r) => r.metadata['branch']
  );
  const fusedResults = applyRRFFusion(branchScoped, params.mode);
  // Snapshot the pre-boost score per result (raw cosine for semantic, RRF for
  // hybrid) so it can be RESTORED for display after ranking. The path-relevance
  // boost and the cross-encoder rerank below are RANKING signals ONLY — they
  // must not inflate the `score` the caller sees, which has to stay on the same
  // scale as `scoreThreshold` (raw cosine) for a threshold set against a visible
  // score to behave. Restores the #119 contract that the in-place boost broke:
  // a ~0.55-cosine hit was displaying ~0.99 after a ×1.8 path boost, so
  // scoreThreshold=0.85 returned nothing despite "0.99" scores on screen.
  const displayScore = new Map<SearchResult, number>();
  for (const r of fusedResults) displayScore.set(r, r.score);
  // Promote results whose file path/symbol matches the query before ranking
  // — surfaces the precisely-named file over content-term magnets, and shapes
  // which candidates enter the rerank pool below.
  applyPathRelevanceBoost(fusedResults, params.query);
  // Soft, deployment-default de-rank (WQM_SEARCH_DERANK): multiply the ranking
  // score of legacy paths (e.g. `old_project/`) so they sink below live code but
  // stay in the set. Ordering-only — the display score is restored below, same as
  // the path boost. A per-call `pathExclude` (hard) removes; this only demotes.
  applyPathDerank(fusedResults, resolveDerankConfig());
  fusedResults.sort((a, b) => b.score - a.score);
  // Collapse same-file chunks BEFORE reranking/slicing so the pool holds
  // distinct files, not repeated chunks of one file.
  const fileDeduped = dedupeByFile(fusedResults);
  // Cross-FILE body dedup: vendored/copied files surface the byte-identical
  // snippet once per copy — collapse to the best-ranked occurrence so the
  // page (and its token cost) holds distinct content. Same-file overlap is
  // already gone via dedupeByFile; this closes the cross-file case. The
  // count is surfaced as `duplicates_collapsed` on the response.
  const { kept: deduped, dropped: duplicatesCollapsed } = dedupeIdenticalBodies(fileDeduped);
  // Cross-encoder rerank is ON by a soft default (a weak w=0.10 blend below;
  // WQM_SEARCH_RERANK=0 disables it). It was historically OFF. Measured on the 12-query
  // known-item benchmark (settled ext4 index, 2026-06-02): the cross-encoder
  // HURT code search — it scored implementation `.rs`/`.ts` files below
  // prose/docs for "where is X" queries, dropping recall@10 to 38% (vs 46%
  // without) and top10 to 67% (vs 83%) at ~40x the latency (932ms vs 23ms).
  // RE-MEASURED 2026-06-10 after the multilingual-e5-large (1024d) retrieval
  // upgrade, 44-query benchmark: still strictly worse — semantic top-3
  // 59.1%→31.8%, MRR 0.48→0.28 at ~48x latency. Better retrieval did NOT
  // rehabilitate this reranker (jina-turbo is English prose-trained); the
  // only gain was PT top-10 (3/8→5/8), so a MULTILINGUAL cross-encoder
  // (e.g. bge-reranker-v2-m3 on the GPU Infinity backend) is the next thing
  // worth testing — not more tuning of this one.
  // The bi-encoder + path-relevance-boosted `deduped` order is strictly better
  // here at a FULL reorder. But the weak w=0.10 blend below is the measured win,
  // so rerank is now ON by a soft default; WQM_SEARCH_RERANK=0 forces it OFF
  // deployment-wide (per-call `rerank` still wins either way).
  // Both follow-ups from those measurements now exist: the daemon serves a
  // MULTILINGUAL cross-encoder when WQM_RERANK_BASE_URL points at the Infinity
  // GPU sidecar (bge-reranker-v2-m3 — see core embedding::rerank), and the
  // pool order BLENDS the two signals instead of fully reordering:
  // `(1-w)·norm(rrf_boosted) + w·norm(rerank)` with w from `rerankWeight` /
  // WQM_SEARCH_RERANK_WEIGHT (1 = legacy pure-reranker order, 0 = rerank off).
  // MEASURED 2026-06-10 (bge-reranker-v2-m3 on GPU, 44 queries): the full
  // reorder is still strictly worse even multilingual (w=1: semantic top1
  // 31.8→6.8, MRR 0.45→0.21) — but as a weak nudge it beats the baseline on
  // every semantic aggregate: w=0.25 → top3 56.8→59.1, top10 68.2→72.7,
  // recall@10 60.2→62.5, MRR 0.45→0.47 at +24ms avg latency; hybrid top3
  // 50→56.8. RE-TUNED 2026-06-13 (BGE-M3, 46q): w=0.05 improved top1/MRR with
  // recall preserved. RE-TUNED AGAIN 2026-06-22 on the live CodeRankEmbed (768d)
  // index (46q A/B): w=0.05 had become a no-op on semantic, so the code default
  // is now 0.10 (semantic top1 56.5→58.7, MRR 0.69→0.70, recall@10 flat); the
  // trade-off is hybrid recall@10 −3.3pp. Deployments can override via
  // WQM_SEARCH_RERANK_WEIGHT.
  const rerankDefault = rerankEnabledByDefault(process.env['WQM_SEARCH_RERANK']);
  const rerankEnabled = params.options.rerank ?? rerankDefault;
  const rerankWeight = Math.min(params.options.rerankWeight ?? RERANK_WEIGHT, 1);
  if (rerankEnabled && rerankWeight >= HIGH_RERANK_WEIGHT_WARNING_THRESHOLD) {
    logDebug('High rerankWeight may degrade code search; use only for experiments', {
      rerankWeight,
      threshold: HIGH_RERANK_WEIGHT_WARNING_THRESHOLD,
      mode: params.mode,
    });
  }
  // Pagination: the [offset, offset+limit) window was over-fetched upstream;
  // size the rerank pool to the window END (not just limit) and slice the page
  // out of the fused/deduped/ranked list AFTER fusion, so pages never overlap.
  const offset = Math.max(0, params.options.offset ?? 0);
  const windowEnd = offset + params.limit;
  const reranked =
    rerankEnabled && rerankWeight > 0
      ? await rerankResults(daemonClient, params.query, deduped, windowEnd, rerankWeight)
      : { results: deduped, outcome: 'off' as RerankOutcome };
  const ranked = reranked.results;
  const { page: finalResults, hasMore } = paginateRanked(ranked, offset, params.limit);
  // Body-dedup can shrink the over-fetched pool below the window probe even
  // though more ranked candidates exist upstream (the pool was fetched at
  // fetchLimit and then collapsed). The PRE-dedup pool size still proves more
  // candidates exist — without this, a duplicate-heavy repo silently loses
  // next_offset and deeper pages become unreachable.
  const hasMoreCode = hasMore || fileDeduped.length > windowEnd;

  // Restore the display score: the ordering above used the path-boosted (and,
  // when enabled, reranked) score, but the number we RETURN is the pre-boost
  // similarity so it stays comparable across queries and aligned with
  // scoreThreshold. When reranking ran, the ordering signal lives on
  // `rerankScore`; `score` is always the raw similarity.
  for (const r of finalResults) {
    const ds = displayScore.get(r);
    if (ds !== undefined) r.score = ds;
  }

  // Context expansion applies to the code results only — scratchpad notes carry
  // no parent unit or graph node, so they are appended afterwards untouched.
  if (params.options.expandContext) await expandParentContext(qdrantClient, finalResults);
  if (params.options.includeGraphContext) {
    await expandGraphContext(daemonClient, finalResults, params.options.branch);
  }

  // Append the project-memory recall lane AFTER the code top-k so notes never
  // displace code. They are tenant-filtered + capped upstream and self-label via
  // `collection: "scratchpad"`.
  const scratchpadHits = params.options.pathGlob ? [] : (params.scratchpadHits ?? []);
  const combinedResults =
    scratchpadHits.length > 0 ? [...finalResults, ...scratchpadHits] : finalResults;
  const collectionsSearched =
    scratchpadHits.length > 0 && !params.collectionsToSearch.includes(SCRATCHPAD_COLLECTION)
      ? [...params.collectionsToSearch, SCRATCHPAD_COLLECTION]
      : params.collectionsToSearch;

  // Collapse the per-hit `branch` metadata AFTER all branch filtering, dedup and
  // context expansion are done (so nothing downstream reads the full set) and
  // BEFORE response shaping (so bytes reflect what ships). The Qdrant payload
  // spread in hitToResult carries `file_metadata.branches` as a ~60-name array
  // in a many-branch repo — the same noise the grep/exact surfaces collapse via
  // the shared helper (CLAUDE.md shared-behavior rule). `params.options.branch`
  // is the effectiveBranch (applyEffectiveBranch upstream; "*" on an auto-widen).
  collapseResultBranchFields(combinedResults, concreteBranchFilter(params.options.branch));

  const response = recordAndBuildResponse(
    stateManager,
    combinedResults,
    { ...params, collectionsToSearch: collectionsSearched },
    params.searchStartMs
  );
  // The orchestrator stamps `translation` on top of this once it knows how the
  // second leg ended; this leg only knows about its own rerank.
  response.pipeline = { rerank: reranked.outcome };
  await attachIndexingProgress(
    response,
    daemonClient,
    params.scope,
    params.currentProjectId ?? params.options.projectId
  );
  // More code candidates beyond this page → tell the agent how to fetch them.
  // (The page-1-only scratchpad lane is intentionally not paginated.)
  if (hasMoreCode) response.next_offset = windowEnd;
  // Pool-level count (collapses across the whole fused candidate pool, not
  // just this page), so report it once — on the first page only — instead of
  // repeating the same number on every page as if each page had deduped it.
  if (duplicatesCollapsed > 0 && offset === 0) {
    response.duplicates_collapsed = duplicatesCollapsed;
  }
  return response;
}
