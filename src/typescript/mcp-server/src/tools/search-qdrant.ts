/**
 * Qdrant search operations: collection search, RRF fusion, parent context,
 * fallback search, and collection existence check.
 */
import type { QdrantClient } from '@qdrant/js-client-rest';
import { describeQdrantError, isCollectionMissing } from '../clients/qdrant-error.js';
import { queryPoints } from '../clients/qdrant-query.js';
import {
  DENSE_VECTOR_NAME,
  SPARSE_VECTOR_NAME,
  RRF_K,
  DEFAULT_LIMIT,
  PROJECTS_COLLECTION,
  tuningFromEnv,
  type SearchMode,
  type SearchResult,
  type SearchCollectionParams,
  type ParentContext,
  type SearchOptions,
  type SearchResponse,
  type FilterParams,
} from './search-types.js';
import { describeFailures, readCollections, type SearchFailure } from './search-failure.js';
import { buildFilter } from './search-filters.js';
import { keepResultsInScope } from './search-path-filters.js';
import { FIELD_CONTENT, FIELD_TITLE, FIELD_PARENT_UNIT_ID } from '../common/native-bridge.js';

/** Env var: `1` makes every vector search EXACT (brute-force) instead of ANN. */
export const QDRANT_EXACT_SEARCH_ENV = 'WQM_QDRANT_EXACT_SEARCH';

/**
 * Qdrant `params` for the vector legs, or `undefined` for the collection
 * defaults (HNSW, approximate).
 *
 * Why a deployment knob: HNSW is a randomized structure. The graph Qdrant
 * builds for the same points differs between builds and is rebuilt by the
 * background optimizer as segments merge, so a query's nearest-neighbour set
 * is a property of the index's PHYSICAL state, not of its content — two
 * indexes of the same commit, or one index before and after an optimizer
 * pass, can return different top-k for the same vector. Exact search removes
 * that variable at the cost of latency, which is the right trade for a
 * measurement that must be reproducible (a benchmark, an experiment) and the
 * wrong one for an interactive session; hence a knob, off by default.
 */
export function qdrantSearchParams(
  env: Record<string, string | undefined> = process.env
): { exact: boolean } | undefined {
  return (env[QDRANT_EXACT_SEARCH_ENV] ?? '').trim() === '1' ? { exact: true } : undefined;
}

/** Map a Qdrant search hit to a SearchResult. */
function hitToResult(
  hit: { id: string | number; score: number; payload?: Record<string, unknown> | null },
  collection: string,
  searchType: 'semantic' | 'keyword'
): SearchResult {
  const result: SearchResult = {
    id: String(hit.id),
    score: hit.score,
    collection,
    content: (hit.payload?.[FIELD_CONTENT] as string) ?? '',
    metadata: { ...hit.payload, _search_type: searchType },
  };
  const title = hit.payload?.[FIELD_TITLE] as string | undefined;
  if (title) result.title = title;
  return result;
}

/** Run the dense (semantic) search leg. */
async function searchDense(
  qdrantClient: QdrantClient,
  params: SearchCollectionParams,
  vector: number[]
): Promise<SearchResult[]> {
  const req: {
    vector: { name: string; vector: number[] };
    limit: number;
    score_threshold: number;
    with_payload: boolean;
    filter?: Record<string, unknown>;
    params?: { exact: boolean };
  } = {
    vector: { name: DENSE_VECTOR_NAME, vector },
    limit: params.limit,
    score_threshold: params.scoreThreshold,
    with_payload: true,
  };
  if (params.filter) req.filter = params.filter;
  const searchParams = qdrantSearchParams();
  if (searchParams) req.params = searchParams;
  const hits = await queryPoints(qdrantClient, params.collection, req);
  return hits.map((h) => hitToResult(h, params.collection, 'semantic'));
}

/** Run the sparse (keyword) search leg. */
async function searchSparse(
  qdrantClient: QdrantClient,
  params: SearchCollectionParams,
  sparseVector: Record<number, number>
): Promise<SearchResult[]> {
  const indices = Object.keys(sparseVector).map(Number);
  const values = Object.values(sparseVector);
  const req: {
    vector: { name: string; vector: { indices: number[]; values: number[] } };
    limit: number;
    score_threshold: number;
    with_payload: boolean;
    filter?: Record<string, unknown>;
    params?: { exact: boolean };
  } = {
    vector: { name: SPARSE_VECTOR_NAME, vector: { indices, values } },
    limit: params.limit,
    score_threshold: params.scoreThreshold * 0.5,
    with_payload: true,
  };
  if (params.filter) req.filter = params.filter;
  const searchParams = qdrantSearchParams();
  if (searchParams) req.params = searchParams;
  const hits = await queryPoints(qdrantClient, params.collection, req);
  return hits.map((h) => hitToResult(h, params.collection, 'keyword'));
}

/** What one collection returned, and what of it could not be read. */
export interface CollectionRead {
  results: SearchResult[];
  failures: SearchFailure[];
}

/** One of the requests that read a collection: its hits, or `undefined` if it had nothing to ask. */
interface Leg {
  part: NonNullable<SearchFailure['part']>;
  run: Promise<SearchResult[] | undefined>;
}

/**
 * Wait for the legs of one collection, which run side by side.
 *
 * Never throws: the legs that answered keep their hits, and `failures` names the ones
 * that did not (or the collection itself, when none answered).
 */
async function readLegs(collection: string, legs: Leg[]): Promise<CollectionRead> {
  const settled = await Promise.allSettled(legs.map(({ run }) => run));
  const answers = settled.flatMap((leg) =>
    leg.status === 'fulfilled' && leg.value ? [leg.value] : []
  );
  const failures = settled.flatMap((leg, index): SearchFailure[] => {
    if (leg.status === 'fulfilled') return [];
    const failure = { collection, cause: describeQdrantError(leg.reason) };
    return [answers.length > 0 ? { ...failure, part: legs[index]!.part } : failure];
  });
  return { results: answers.flat(), failures };
}

/** Search a single collection with dense and/or sparse vectors, next to a symbol lookup. */
export function searchCollection(
  qdrantClient: QdrantClient,
  params: SearchCollectionParams,
  symbols?: Leg['run']
): Promise<CollectionRead> {
  const { collection, mode, denseEmbedding, sparseVector } = params;
  const legs: Leg[] = [];
  if (mode !== 'keyword' && denseEmbedding) {
    legs.push({ part: 'semantic', run: searchDense(qdrantClient, params, denseEmbedding) });
  }
  // No known word in the query: nothing to ask Qdrant, so not a leg that answered.
  if (mode !== 'semantic' && sparseVector && Object.keys(sparseVector).length > 0) {
    legs.push({ part: 'keyword', run: searchSparse(qdrantClient, params, sparseVector) });
  }
  if (symbols) legs.push({ part: 'symbol lookup', run: symbols });
  return readLegs(collection, legs);
}

/**
 * Stable per-file identity for a search hit. Every chunk of a file shares its
 * `document_id` (stable across branches); path fallbacks cover collections
 * that don't carry it, and the point id is the last resort (e.g. scratchpad
 * notes), which degrades gracefully to per-chunk identity. Shared by RRF
 * fusion and the same-file dedup in search-helpers so ranking and dedup agree
 * on granularity.
 */
export function resultFileKey(result: SearchResult): string {
  return (
    (result.metadata['document_id'] as string | undefined) ??
    (result.metadata['relative_path'] as string | undefined) ??
    (result.metadata['file_path'] as string | undefined) ??
    result.id
  );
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
export function dedupeByFile(results: SearchResult[]): SearchResult[] {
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

/** Down-weight applied to sparse-leg chunks that the dense leg did NOT also
 * retrieve ("unconfirmed" keyword hits).
 *
 * Why: for natural-language queries the BM25 leg is noise-heavy — files
 * stuffed with common query terms (README, reference docs, changelogs) fill
 * its ranking, and plain RRF hands each of them a vote interleaved with the
 * dense leg's, displacing semantically-found code from the final top-k. A
 * chunk the dense leg retrieved as well needs no demotion: the same-chunk
 * double vote is a high-precision agreement signal and is what hybrid's
 * top-1/top-3 edge over pure semantic comes from. This factor STACKS on top of
 * {@link KEYWORD_WEIGHT}: the keyword leg is first scaled globally by
 * KEYWORD_WEIGHT (dense-dominant fusion), then sparse-ONLY entries are demoted
 * further by this factor — so an unconfirmed sparse vote contributes
 * ≈ KEYWORD_WEIGHT × SPARSE_ONLY_WEIGHT of a raw RRF vote, acting as backfill
 * below dense ordering. The path-relevance boost (up to ×1.8) applied after
 * fusion can still lift a sparse-only hit whose file path/symbol matches the
 * query — the exact-identifier rescue case — past the dense tail.
 *
 * Tunable via WQM_SPARSE_ONLY_WEIGHT; re-tune with KEYWORD_WEIGHT against the
 * benchmark (`search_eval`, hybrid mode) after retrieval-side changes. */
const SPARSE_ONLY_WEIGHT = tuningFromEnv('WQM_SPARSE_ONLY_WEIGHT', 0.5);

/**
 * Global down-weight applied to EVERY keyword/sparse RRF contribution (both
 * dense-confirmed and sparse-only), making fusion strongly dense-dominant.
 *
 * Why: the BM25 leg subtokenizes identifiers (`applyRRFFusion` -> apply, rrf,
 * fusion) for recall, which floods the query with common subtokens (apply,
 * fusion, implementation) that BM25-match many files. Pure rank fusion discards
 * IDF, so those low-precision sparse hits got the same RRF weight as a rare
 * high-IDF identifier match and displaced the strong dense top-1 — measured as
 * hybrid recall@10 38% vs semantic 58.7% on the 46-query benchmark (identifier
 * queries collapsed 83% -> 17%). Scaling the whole sparse leg down turns it into
 * a tie-breaker/backfill that can lift confirmed agreements and path-matched
 * hits without overriding dense ordering. Tunable via WQM_KEYWORD_WEIGHT; re-tune
 * against the benchmark (`search_eval`, hybrid mode) — semantic mode is the
 * sparse-off upper bound (~59).
 */
const KEYWORD_WEIGHT = tuningFromEnv('WQM_KEYWORD_WEIGHT', 0.25);

/**
 * Apply Reciprocal Rank Fusion to combine results.
 * RRF score = sum(1 / (k + rank_i)) for each chunk across the two leg
 * rankings, with sparse-only chunks down-weighted by
 * {@link SPARSE_ONLY_WEIGHT} (dense-primary fusion: the dense leg orders the
 * list, same-chunk agreement boosts, unconfirmed keyword hits backfill).
 */
export function applyRRFFusion(results: SearchResult[], mode: SearchMode): SearchResult[] {
  if (mode !== 'hybrid' || results.length === 0) return results;

  const semanticResults = results.filter((r) => r.metadata['_search_type'] === 'semantic');
  const keywordResults = results.filter((r) => r.metadata['_search_type'] === 'keyword');

  if (semanticResults.length === 0 || keywordResults.length === 0) return results;

  const rrfScores = new Map<string, { score: number; result: SearchResult }>();

  semanticResults.forEach((result, rank) => {
    const key = `${result.collection}:${result.id}`;
    const rrfScore = 1 / (RRF_K + rank + 1);
    const existing = rrfScores.get(key);
    if (existing) existing.score += rrfScore;
    else rrfScores.set(key, { score: rrfScore, result: { ...result } });
  });

  keywordResults.forEach((result, rank) => {
    const key = `${result.collection}:${result.id}`;
    // Dense-dominant fusion: scale the whole keyword leg by KEYWORD_WEIGHT so it
    // backfills/breaks ties below dense ordering instead of displacing it.
    const rrfScore = (1 / (RRF_K + rank + 1)) * KEYWORD_WEIGHT;
    const existing = rrfScores.get(key);
    // Confirmed by the dense leg: weighted vote on top of the dense one.
    // Dense leg never saw this chunk: demoted further (sparse-only, unconfirmed).
    if (existing) existing.score += rrfScore;
    else rrfScores.set(key, { score: rrfScore * SPARSE_ONLY_WEIGHT, result: { ...result } });
  });

  return Array.from(rrfScores.values()).map(({ score, result }) => ({
    ...result,
    score,
    metadata: { ...result.metadata, _search_type: 'hybrid' },
  }));
}

/** Index results by collection and parent ID for batch retrieval. */
function indexByParent(results: SearchResult[]): Map<string, Map<string, SearchResult[]>> {
  const parentsByCollection = new Map<string, Map<string, SearchResult[]>>();
  for (const result of results) {
    const parentId = result.metadata[FIELD_PARENT_UNIT_ID] as string | undefined;
    if (!parentId) continue;
    let collMap = parentsByCollection.get(result.collection);
    if (!collMap) {
      collMap = new Map();
      parentsByCollection.set(result.collection, collMap);
    }
    let bucket = collMap.get(parentId);
    if (!bucket) {
      bucket = [];
      collMap.set(parentId, bucket);
    }
    bucket.push(result);
  }
  return parentsByCollection;
}

/** Fetch parent points for one collection and attach context to linked results. */
async function attachParentsForCollection(
  qdrantClient: QdrantClient,
  collection: string,
  parentMap: Map<string, SearchResult[]>
): Promise<void> {
  const parentIds = Array.from(parentMap.keys());
  if (parentIds.length === 0) return;
  try {
    const points = await qdrantClient.retrieve(collection, { ids: parentIds, with_payload: true });
    for (const point of points) {
      const linked = parentMap.get(String(point.id));
      if (!linked) continue;
      const ctx: ParentContext = {
        parent_unit_id: String(point.id),
        unit_type: (point.payload?.['unit_type'] as string) ?? 'unknown',
        unit_text: (point.payload?.['unit_text'] as string) ?? '',
      };
      const locator = point.payload?.['locator'] as Record<string, unknown> | undefined;
      if (locator) ctx.locator = locator;
      for (const r of linked) r.parent_context = ctx;
    }
  } catch {
    // Parent records may not exist yet (pre-migration data)
  }
}

/** Expand parent context for search results (fetches parent unit records). */
export async function expandParentContext(
  qdrantClient: QdrantClient,
  results: SearchResult[]
): Promise<void> {
  const parentsByCollection = indexByParent(results);
  for (const [collection, parentMap] of parentsByCollection) {
    await attachParentsForCollection(qdrantClient, collection, parentMap);
  }
}

/** Retrieve a single parent unit by ID for on-demand expansion. */
export async function retrieveParent(
  qdrantClient: QdrantClient,
  parentUnitId: string,
  collection: string
): Promise<ParentContext | null> {
  try {
    const points = await qdrantClient.retrieve(collection, {
      ids: [parentUnitId],
      with_payload: true,
    });

    const point = points[0];
    if (!point) return null;

    const context: ParentContext = {
      parent_unit_id: String(point.id),
      unit_type: (point.payload?.['unit_type'] as string) ?? 'unknown',
      unit_text: (point.payload?.['unit_text'] as string) ?? '',
    };

    const locator = point.payload?.['locator'] as Record<string, unknown> | undefined;
    if (locator) context.locator = locator;

    return context;
  } catch {
    return null;
  }
}

/** Text-match points from a scroll result against a query string. */
function matchScrollPoints(
  points: Array<{ id: string | number; payload?: Record<string, unknown> | null }>,
  collection: string,
  queryLower: string
): SearchResult[] {
  const matched: SearchResult[] = [];
  for (const point of points) {
    const content = (point.payload?.[FIELD_CONTENT] as string) ?? '';
    const titlePayload = (point.payload?.[FIELD_TITLE] as string) ?? '';
    if (
      !content.toLowerCase().includes(queryLower) &&
      !titlePayload.toLowerCase().includes(queryLower)
    )
      continue;
    const result: SearchResult = {
      id: String(point.id),
      score: 0.5,
      collection,
      content,
      metadata: { ...point.payload, _search_type: 'fallback' },
    };
    if (titlePayload) result.title = titlePayload;
    matched.push(result);
  }
  return matched;
}

/** Resolved tenant context for the fallback path. */
export interface FallbackTenantContext {
  /** Resolved project ID — required when `scope === 'project'`. */
  currentProjectId: string | undefined;
  /** Optional base_points list for instance-aware filtering. */
  basePoints: string[] | undefined;
}

/** The scroll filter of the fallback for one collection; `null` when nothing narrows it. */
function buildFallbackFilter(
  collection: string,
  options: SearchOptions,
  context: FallbackTenantContext
): Record<string, unknown> | null {
  const filterParams: FilterParams = {
    collection,
    scope: options.scope ?? 'project',
    projectId: context.currentProjectId,
    branch: options.branch,
    fallbackBranch: options.fallbackBranch,
    fileType: options.fileType,
    libraryName: options.libraryName,
    tag: options.tag,
    tags: options.tags,
    pathGlob: options.pathGlob,
    component: options.component,
    basePoints: collection === PROJECTS_COLLECTION ? context.basePoints : undefined,
    excludeTests: options.excludeTests,
  };
  return buildFilter(filterParams);
}

/** The chunks that hold the whole query, among the first ones of the collection. */
async function searchText(
  qdrantClient: QdrantClient,
  collection: string,
  scannedChunks: number,
  options: SearchOptions,
  context: FallbackTenantContext
): Promise<SearchResult[]> {
  const filter = buildFallbackFilter(collection, options, context);
  const { points } = await qdrantClient.scroll(collection, {
    limit: scannedChunks,
    with_payload: true,
    ...(filter ? { filter } : {}),
  });
  // A coarse keyword match within the page, which the filter keeps to the tenant in
  // project scope; `global` and `all` ask for every tenant.
  return matchScrollPoints(points, collection, options.query.toLowerCase());
}

/**
 * Fallback search when the query has no vector to search with; `cause` says why.
 *
 * Closes F-001: scrolls Qdrant with the filter that `buildFilter` makes for
 * the primary search path, if anything narrows it. A project-scoped search
 * whose project was not resolved scrolls nothing, and its `status_reason`
 * says so.
 *
 * Always `uncertain`: it looks for the whole query, word for word, in the first
 * chunks Qdrant returns, so finding nothing says next to nothing. The symbols that
 * the query names come first: `lookUpSymbols` finds them without a vector.
 */
export async function fallbackSearch(
  qdrantClient: QdrantClient,
  options: SearchOptions,
  collections: string[],
  context: FallbackTenantContext,
  cause = 'Daemon unavailable',
  lookUpSymbols: (collection: string) => Leg['run'] = () => Promise.resolve(undefined)
): Promise<SearchResponse> {
  const scope = options.scope ?? 'project';
  const limit = options.limit ?? DEFAULT_LIMIT;
  // Honour the caller's page offset (parity with retrieve/grep): over-fetch
  // deep enough to cover the window, then slice it out locally.
  const rawOffset = options.offset ?? 0;
  const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
  const scannedChunks = (offset + limit) * 3;

  // F-001: project-scope fallback with unresolved tenant — never scroll. A broad
  // scroll + local substring match would leak documents from foreign tenants.
  const refused = scope === 'project' && !context.currentProjectId;
  const reads = await Promise.all(
    (refused ? [] : collections).map((collection) =>
      readLegs(collection, [
        { part: 'symbol lookup', run: lookUpSymbols(collection) },
        {
          part: 'text',
          run: searchText(qdrantClient, collection, scannedChunks, options, context),
        },
      ])
    )
  );
  const inScope = await keepResultsInScope(
    reads.flatMap((read) => read.results),
    options
  );
  const results = dedupeByFile(inScope);
  const failures = reads.flatMap((read) => read.failures);

  const limitedResults = results.slice(offset, offset + limit);
  let statusReason = refused
    ? `${cause} and project scope unresolved - cannot run cross-tenant fallback. Refused collections: ${collections.join(', ')}`
    : `${cause} - using fallback text search (the whole query, literally, in the first ${scannedChunks} chunks of each collection)`;
  if (failures.length > 0) statusReason += `. ${describeFailures(failures)}`;
  // No indexing block here: fallback runs precisely when the daemon
  // is unreachable. The cached probe in search-helpers will return any
  // recent value transparently on the normal path; we don't fire a fresh
  // gRPC here only to have it fail.
  return {
    results: limitedResults,
    total: limitedResults.length,
    query: options.query,
    mode: options.mode ?? 'semantic',
    scope,
    collections_searched: refused ? [] : readCollections(collections, failures),
    status: 'uncertain',
    status_reason: statusReason,
  };
}

/** Check if a collection exists. Throws when Qdrant cannot say: no answer is not a "no". */
export async function collectionExists(
  qdrantClient: QdrantClient,
  collectionName: string
): Promise<boolean> {
  try {
    await qdrantClient.getCollection(collectionName);
    return true;
  } catch (error) {
    if (isCollectionMissing(error)) return false;
    throw new Error(`Could not check collection ${collectionName}: ${describeQdrantError(error)}`);
  }
}
