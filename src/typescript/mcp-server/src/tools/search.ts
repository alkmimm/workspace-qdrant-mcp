/**
 * Search tool facade — delegates to domain-specific modules.
 *
 * - search-types.ts: Types, interfaces, constants
 * - search-filters.ts: Filter construction, collection determination
 * - search-qdrant.ts: Qdrant search, RRF fusion, parent context, fallback
 * - search-exact.ts: FTS5 exact/substring search via daemon
 * - search-expansion.ts: Tag-based BM25 query expansion
 * - search-helpers.ts: Phase helpers (project context, embeddings, fan-out, finalize)
 */

import { randomUUID } from 'node:crypto';
import type { QdrantClient } from '@qdrant/js-client-rest';
import { getQdrantClient } from '../clients/qdrant-client-factory.js';
import { effectivenessTracker } from '../clients/effectiveness-signals.js';
import { createQueryTranslatorFromEnv, type QueryTranslator } from '../clients/query-translator.js';
import { fuseQueryLegs } from './search-query-fusion.js';
import { recordSearchOutcome } from './search-outcome.js';
import { resolveTranslatedQuery } from './search-translated-leg.js';

/** Record how the translation leg ended on the outgoing response, keeping the
 *  rerank outcome finalizeResults already stamped for that leg. */
function stampTranslation(response: SearchResponse, outcome: TranslationOutcome): void {
  response.pipeline = { ...(response.pipeline ?? { rerank: 'off' }), translation: outcome };
}
import { recordTranslatedLegHits, recordTranslatedLegSkipped } from '../telemetry/metrics.js';
import { logInfo, logWarn } from '../utils/logger.js';
import { truncateChars } from '../utils/truncate.js';
import type { DaemonClient } from '../clients/daemon-client.js';
import type { SqliteStateManager } from '../clients/sqlite-state-manager.js';
import type { SearchDbReader } from '../clients/search-db-reader.js';
import type { ProjectDetector } from '../utils/project-detector.js';
import { SERVER_VERSION as MCP_SERVER_VERSION } from '../server-types.js';

// Re-export all types so existing imports from './search.js' continue to work
export type {
  SearchMode,
  SearchScope,
  SearchOptions,
  ParentContext,
  SearchResult,
  SearchResponse,
  SearchToolConfig,
  FilterParams,
  SearchCollectionParams,
  GraphContext,
  GraphContextNode,
} from './search-types.js';

import type {
  SearchMode,
  SearchOptions,
  SearchResponse,
  SearchScope,
  SearchToolConfig,
  ParentContext,
  SearchResult,
  TranslationOutcome,
} from './search-types.js';
import {
  DEFAULT_LIMIT,
  DEFAULT_SCORE_THRESHOLD,
  DEFAULT_EXPANSION_WEIGHT,
  DEFAULT_MAX_EXPANDED_KEYWORDS,
  PROJECTS_COLLECTION,
  SCRATCHPAD_COLLECTION,
} from './search-types.js';
import {
  applyEffectiveBranch,
  collapseResultBranchFields,
  concreteBranchFilter,
  resolveFallbackBranch,
  resolveProjectIdentity,
} from './branch-scope.js';
import {
  createFallbackGuard,
  guardWidened,
  withheldNote,
  type FallbackGuard,
} from './fallback-guard.js';
import { worktreeReadNote } from './worktree-note.js';
import { projectEcho, recordedIdentity } from './project-echo.js';

import {
  addUncertainty,
  describeFailures,
  incompleteSearchHint,
  isolationBypassedReason,
  missIsEstablished,
  readCollections,
  type SearchFailure,
} from './search-failure.js';
import { determineCollections } from './search-filters.js';
import { diagnoseEmptyResult, EMPTY_DIAGNOSIS_PROBE_LIMIT } from './empty-diagnosis.js';
import { retrieveParent, collectionExists, fallbackSearch } from './search-qdrant.js';
import { searchExact } from './search-exact.js';
import { expandSparseWithTags } from './search-expansion.js';
import { shapeHitPayloads } from './search-shaping.js';
import {
  resolveProjectContext,
  logSearchEventPre,
  generateEmbeddings,
  searchAllCollections,
  searchScratchpadLane,
  searchSupplementalSymbolCandidates,
  scratchpadLaneEnabled,
  finalizeResults,
  reconcileNextOffset,
  unresolvedProjectResponse,
  type QueryVectors,
} from './search-helpers.js';

/** One pass of the pipeline: its answer, and what it could not read. */
interface SearchLeg {
  response: SearchResponse;
  failures: SearchFailure[];
}

/** What two passes searched between them. */
function searchedByEither(a: SearchResponse, b: SearchResponse): string[] {
  return [...new Set([...a.collections_searched, ...b.collections_searched])];
}

/** What a semantic search is scoped to, resolved before anything is embedded. */
interface SearchContext {
  currentProjectId: string | undefined;
  basePoints: string[] | undefined;
  effectiveBranch: string | undefined;
  basePointsDegraded: boolean;
  basePointsActiveCount: number | undefined;
  projectProblem: string | undefined;
}

/**
 * Search tool for hybrid semantic + keyword search
 */
export class SearchTool {
  private readonly qdrantClient: QdrantClient;
  private readonly daemonClient: DaemonClient;
  private readonly _stateManager: SqliteStateManager;
  private readonly projectDetector: ProjectDetector;
  private readonly enableTagExpansion: boolean;
  private readonly expansionWeight: number;
  private readonly maxExpandedKeywords: number;
  private readonly searchDbReader: SearchDbReader | undefined;
  /** Null unless WQM_TRANSLATE_BASE_URL + _MODEL are both set (default: off). */
  private readonly queryTranslator: QueryTranslator | null;

  constructor(
    config: SearchToolConfig,
    daemonClient: DaemonClient,
    stateManager: SqliteStateManager,
    projectDetector: ProjectDetector,
    searchDbReader?: SearchDbReader
  ) {
    this.qdrantClient = getQdrantClient({
      url: config.qdrantUrl,
      apiKey: config.qdrantApiKey,
      timeout: config.qdrantTimeout,
    });
    this.daemonClient = daemonClient;
    this._stateManager = stateManager;
    this.projectDetector = projectDetector;
    this.enableTagExpansion = config.enableTagExpansion ?? true;
    this.expansionWeight = config.expansionWeight ?? DEFAULT_EXPANSION_WEIGHT;
    this.maxExpandedKeywords = config.maxExpandedKeywords ?? DEFAULT_MAX_EXPANDED_KEYWORDS;
    this.searchDbReader = searchDbReader;
    this.queryTranslator = createQueryTranslatorFromEnv();
  }

  get stateManager(): SqliteStateManager {
    return this._stateManager;
  }

  private async prepareEmbeddings(
    query: string,
    mode: SearchMode,
    collectionsToSearch: string[],
    currentProjectId: string | undefined
  ): ReturnType<typeof generateEmbeddings> {
    const vectors = await generateEmbeddings(this.daemonClient, query, mode, collectionsToSearch);
    if ('unavailable' in vectors || !vectors.sparseVector || !this.enableTagExpansion) {
      return vectors;
    }
    const sparseVector = await expandSparseWithTags(
      this.daemonClient,
      this._stateManager,
      query,
      vectors.sparseVector,
      collectionsToSearch,
      this.expansionWeight,
      this.maxExpandedKeywords,
      currentProjectId
    );
    return { ...vectors, sparseVector };
  }

  private async resolveContextAndLog(
    options: SearchOptions,
    query: string,
    limit: number,
    scope: SearchScope,
    projectId: string | undefined,
    eventId: string
  ): Promise<SearchContext> {
    const resolution = await resolveProjectContext(
      projectId,
      scope,
      this.projectDetector,
      this._stateManager
    );
    const effectiveBranch =
      options.branch === undefined && scope === 'project'
        ? resolution.currentBranch
        : options.branch;
    logSearchEventPre(this._stateManager, eventId, resolution.currentProjectId, query, limit, {
      collection: options.collection,
      scope,
      branch: effectiveBranch,
      fileType: options.fileType,
      libraryName: options.libraryName,
      tag: options.tag,
      pathGlob: options.pathGlob,
      pathExclude: options.pathExclude,
      excludeTests: options.excludeTests,
      actor: options.telemetryActor,
    });
    return {
      currentProjectId: resolution.currentProjectId,
      basePoints: resolution.basePoints,
      effectiveBranch,
      basePointsDegraded: resolution.basePointsDegraded ?? false,
      basePointsActiveCount: resolution.basePointsActiveCount,
      projectProblem: resolution.projectProblem,
    };
  }

  async search(options: SearchOptions): Promise<SearchResponse> {
    // Single shaping pass at the outer boundary keeps the budget-cap
    // logic in one place and applies to every exit (exact, fallback,
    // and normal pipeline) without sprinkling it through helpers.
    // The eventId is generated here so the post-shape token-economy
    // update can attribute metrics to the same search_events row that
    // the inner pipeline already wrote/updated. Spec:
    // docs/specs/20-token-economy-instrumentation.md
    const eventId = randomUUID();
    const startedAt = Date.now();
    let response: SearchResponse;
    try {
      response = await this.executeSearch(options, eventId, startedAt);
    } catch (error) {
      recordSearchOutcome(this._stateManager, eventId, startedAt, [], 'error');
      throw error;
    }
    const { response: shaped, metrics } = shapeHitPayloads(response, options);
    // Reconcile pagination with the byte budget (P1.5 B × C): shaping runs the
    // byte budget AFTER executeSearch set next_offset = offset+limit. If it
    // dropped trailing CODE hits, repoint next_offset at the first dropped hit
    // so the next page resumes there (else those ranks are unreachable). Count
    // only code hits — the scratchpad lane trails and is page-1-only.
    const pageOffset = Math.max(0, options.offset ?? 0);
    const preCode = response.results.filter((r) => r.collection !== SCRATCHPAD_COLLECTION).length;
    const keptCode = shaped.results.filter((r) => r.collection !== SCRATCHPAD_COLLECTION).length;
    const reconciled = reconcileNextOffset(
      pageOffset,
      preCode,
      keptCode,
      shaped.next_offset !== undefined
    );
    if (reconciled !== undefined) shaped.next_offset = reconciled;
    this._stateManager.updateSearchEventEconomy(eventId, {
      bytesIn: metrics.bytesInShaped,
      bytesOut: metrics.bytesOutShaped,
      hitsTruncated: metrics.hitsTruncated,
      shapeMode: metrics.mode,
      toolVersion: MCP_SERVER_VERSION,
    });
    // Effectiveness signals (spec 20 §1.2): remember what this search
    // returned so a retrieve() of one of these hits within the escalation
    // window links back via parent_event_id. Covers the exact path too —
    // it exits through this same shaping boundary. Record every spelling a
    // later retrieve might use: point id, document_id, absolute and
    // repo-relative paths (ref matching is exact-string).
    const hitRefs: string[] = [];
    for (const r of shaped.results) {
      hitRefs.push(String(r.id));
      for (const key of ['document_id', 'file_path', 'relative_path']) {
        const v = r.metadata?.[key];
        if (typeof v === 'string' && v !== '') hitRefs.push(v);
      }
    }
    effectivenessTracker.noteHits(eventId, hitRefs);
    // Worktree callers get MAIN-anchored paths; tell them how to Read their own
    // copy once (only when there are results to translate).
    if (shaped.results.length > 0) {
      const wtNote = worktreeReadNote();
      if (wtNote) shaped.worktree = wtNote;
    }
    // Name the project the answer came from and HOW it was resolved (cwd /
    // sticky-cwd / projectId / sole-project): field feedback — a cwd-less search
    // answered from the previous repo via the sticky cwd and nothing in the
    // envelope said so. Only tenant-addressed reads carry it: the exact path
    // treats only scope "all" as unscoped (scope "global" is still tenant-
    // filtered there) while semantic scope "global" is cross-tenant; and the
    // libraries/rules collections are not tenant-addressed (parity with retrieve).
    const scope = options.scope ?? 'project';
    const tenantScoped = options.exact === true ? scope !== 'all' : scope === 'project';
    const collection = options.collection;
    const tenantAddressed =
      collection === undefined || collection === 'projects' || collection === 'scratchpad';
    if (tenantScoped && tenantAddressed) {
      // The pipeline already resolved this identity (and recorded it on the
      // request); only a cwd-less stdio call has nothing recorded.
      const identity =
        recordedIdentity() ??
        (await resolveProjectIdentity(
          this.projectDetector,
          options.projectId,
          true,
          this._stateManager ?? undefined
        ));
      Object.assign(shaped, projectEcho(identity, options.projectId));
    }
    return shaped;
  }

  private async executeSearch(
    options: SearchOptions,
    eventId: string,
    startedAt: number
  ): Promise<SearchResponse> {
    if (options.exact) {
      return searchExact(
        this.qdrantClient,
        this.daemonClient,
        this._stateManager,
        this.projectDetector,
        options,
        eventId,
        this.searchDbReader
      );
    }
    const mode = options.mode ?? 'semantic';
    const limit = options.limit ?? DEFAULT_LIMIT;
    const scope = options.scope ?? 'project';
    const context = await this.resolveContextAndLog(
      options,
      options.query,
      limit,
      scope,
      options.projectId,
      eventId
    );
    // F-004 (semantic parity): a project-scoped search whose tenant could not be
    // resolved MUST refuse rather than run unfiltered. buildProjectCondition drops
    // the tenant filter on an undefined projectId, so proceeding would silently
    // return cross-tenant results (another repo's code). grep / search_exact /
    // retrieve / list / graph all already refuse here — the semantic path was the
    // lone gap. Explicit scope:"all"/"global" is unaffected (it intends no tenant).
    if (scope === 'project' && !context.currentProjectId) {
      recordSearchOutcome(this._stateManager, eventId, startedAt, [], 'unresolved_tenant');
      return unresolvedProjectResponse(options.query, mode, scope, context.projectProblem);
    }
    const collectionsToSearch = determineCollections(
      options.collection,
      scope,
      options.includeLibraries ?? false
    );
    const response = await this.rankedSearch(
      options,
      mode,
      limit,
      scope,
      context,
      collectionsToSearch
    );
    // Collapse the per-hit `branch` metadata AFTER all branch filtering, dedup and
    // context expansion are done (so nothing downstream reads the full set) and
    // BEFORE response shaping (so bytes reflect what ships). The Qdrant payload
    // spread in hitToResult carries `file_metadata.branches` as a ~60-name array
    // in a many-branch repo — the same noise the grep/exact surfaces collapse via
    // the shared helper (CLAUDE.md shared-behavior rule).
    collapseResultBranchFields(response.results, concreteBranchFilter(context.effectiveBranch));
    const incomplete = response.status === 'uncertain';
    const found = response.results.some((r) => collectionsToSearch.includes(r.collection));
    if (incomplete) {
      logWarn('Search did not complete', {
        event_id: eventId,
        project_id: context.currentProjectId,
        hits: response.total,
        reason: response.status_reason,
      });
      const unread = collectionsToSearch.filter((c) => !response.collections_searched.includes(c));
      if (!found || unread.length > 0) {
        const hint = incompleteSearchHint(found ? unread : collectionsToSearch);
        response.hint = response.hint ? `${response.hint} ${hint}` : hint;
      }
    }
    recordSearchOutcome(
      this._stateManager,
      eventId,
      startedAt,
      response.results,
      incomplete && !found ? 'error' : undefined
    );
    // F-014: said last, because it is not a failure. The tenant filter still
    // applies; only the narrowing to one clone or worktree was bypassed.
    if (context.basePointsDegraded) {
      addUncertainty(response, isolationBypassedReason(context.basePointsActiveCount));
    }
    return response;
  }

  /**
   * The ranked pipeline: every leg, retry and probe of a search already scoped.
   *
   * Here `uncertain` means one thing: part of the search did not run. What explains or
   * replaces an empty answer runs only while the miss itself is established.
   */
  private async rankedSearch(
    options: SearchOptions,
    mode: SearchMode,
    limit: number,
    scope: SearchScope,
    context: SearchContext,
    collectionsToSearch: string[]
  ): Promise<SearchResponse> {
    const { currentProjectId, basePoints, effectiveBranch } = context;
    const concreteEffective = concreteBranchFilter(effectiveBranch);
    let fallbackBranch: string | undefined;
    let fallbackGuard: FallbackGuard | undefined;
    if (currentProjectId && concreteEffective) {
      const watchFolderId = this._stateManager.getWatchFolderIdByTenantId(currentProjectId);
      const baseBranch = watchFolderId
        ? this._stateManager.getBaseBranch(watchFolderId, concreteEffective)
        : null;
      fallbackBranch = resolveFallbackBranch({ effectiveBranch, baseBranch });
      fallbackGuard = createFallbackGuard({
        stateManager: this._stateManager,
        watchFolderId,
        projectRoot: this._stateManager.getProjectById(currentProjectId).data?.project_path,
        branch: concreteEffective,
        fallbackBranch,
      });
    }
    const baseEffectiveOptions = applyEffectiveBranch(options, effectiveBranch);
    const effectiveOptions = fallbackBranch
      ? { ...baseEffectiveOptions, fallbackBranch, fallbackGuard }
      : baseEffectiveOptions;
    const vectors = await this.prepareEmbeddings(
      effectiveOptions.query,
      mode,
      collectionsToSearch,
      currentProjectId
    );
    if ('unavailable' in vectors) {
      // The translated query is not tried: its vector comes from the same provider.
      return fallbackSearch(
        this.qdrantClient,
        effectiveOptions,
        collectionsToSearch,
        { currentProjectId, basePoints },
        vectors.unavailable,
        (collection) =>
          searchSupplementalSymbolCandidates(this.qdrantClient, collection, {
            stateManager: this._stateManager,
            currentProjectId,
            basePoints,
            options: effectiveOptions,
          })
      );
    }
    const runLeg = (
      opts: SearchOptions,
      fb: string | undefined,
      legVectors: QueryVectors,
      collections = collectionsToSearch
    ): Promise<SearchLeg> =>
      this.runSearchAndFinalize(
        opts,
        mode,
        limit,
        scope,
        collections,
        currentProjectId,
        basePoints,
        fb,
        legVectors
      );
    const nothingRead = (r: SearchResponse): boolean =>
      !collectionsToSearch.some((c) => r.collections_searched.includes(c));
    // Hits from what was asked for: the project-memory scratchpad lane appends
    // notes nobody asked for, and those must not pass for an answer.
    const askedHits = (r: SearchResponse): number =>
      r.results.filter((x) => collectionsToSearch.includes(x.collection)).length;

    // Second leg (query translation, off by default): kick the SLM off BEFORE
    // awaiting the primary search so the round-trip overlaps it instead of
    // adding to it. Every failure path resolves to `query: null`, which leaves
    // `primary` exactly as it is today. See search-translated-leg.ts.
    const translationPromise = resolveTranslatedQuery(
      options.query,
      this.queryTranslator,
      process.env,
      options.telemetryActor,
      options.telemetryIsBenchmark ?? false
    );
    const primaryPromise = runLeg(effectiveOptions, fallbackBranch, vectors);
    const translation = await translationPromise;

    // How the second leg ended, stamped on whatever response goes out below.
    // `reason` covers the gates; a leg that was produced and then dropped for a
    // degraded embedding is its own outcome, because "translated" would claim
    // a fusion that never happened.
    let translationOutcome: TranslationOutcome = translation.reason;
    let translatedFailure: string | undefined;
    // Put before the original query's failures when the translated one did not share them.
    let failurePrefix = '';
    let original: SearchLeg;
    let primary: SearchResponse;
    if (translation.query === null) {
      original = await primaryPromise;
      primary = original.response;
    } else {
      // Same options and filters — only the text being embedded differs, so
      // the two legs are directly comparable rankings of the same corpus slice.
      const translatedOptions: SearchOptions = { ...effectiveOptions, query: translation.query };
      const translatedVectors = await this.prepareEmbeddings(
        translation.query,
        mode,
        collectionsToSearch,
        currentProjectId
      );
      original = await primaryPromise;
      primary = original.response;
      // A SECOND leg that could not be embedded, or that read nothing, is dropped
      // and the single-leg answer stands: its failure is only worth telling when
      // that answer is empty (below). It does not run at all after a primary that
      // read nothing, because it would only fail again. Counted so the dashboard
      // can tell "the leg contributed nothing" from "the leg never ran"; without
      // it, healthy translations against zero contributed hits reads as a useless
      // feature.
      const translatedLeg =
        'unavailable' in translatedVectors || nothingRead(primary)
          ? undefined
          : (await runLeg(translatedOptions, fallbackBranch, translatedVectors)).response;
      translatedFailure =
        'unavailable' in translatedVectors
          ? translatedVectors.unavailable
          : translatedLeg?.status_reason;
      if (!translatedLeg || nothingRead(translatedLeg)) {
        recordTranslatedLegSkipped();
        translationOutcome = 'leg-skipped';
      } else {
        const fusedResults = fuseQueryLegs(primary.results, translatedLeg.results, { limit });
        // Effectiveness, not just activity: how many of the hits we are about to
        // return did the translated leg actually put there. A deployment where
        // the leg fires constantly but places nothing is paying latency for
        // nothing, and only this distinguishes the two.
        const originalKeys = new Set(primary.results.map((r) => `${r.collection}:${r.id}`));
        let bothLegs = 0;
        let translatedOnly = 0;
        for (const hit of fusedResults) {
          if (hit.metadata['_query_legs'] === 'both') bothLegs += 1;
          else if (!originalKeys.has(`${hit.collection}:${hit.id}`)) translatedOnly += 1;
        }
        recordTranslatedLegHits(bothLegs, translatedOnly);
        // Per-search outcome of the second leg, shipped to Loki alongside the
        // `[query-language]` line. The counters say HOW MANY hits translation
        // contributed; this says WHICH SEARCHES it rescued — the difference
        // between knowing the feature is active and being able to point at a
        // query it saved. Emitted here rather than folded into the earlier line
        // because the contribution is only known after fusion.
        logInfo('[translated-leg]', {
          query: truncateChars(options.query, 300),
          translated: truncateChars(translation.query, 300),
          hits_total: fusedResults.length,
          hits_translated_only: translatedOnly,
          hits_both_legs: bothLegs,
          rescued: translatedOnly > 0,
          actor: options.telemetryIsBenchmark ? 'benchmark' : (options.telemetryActor ?? 'other'),
        });
        primary = {
          ...primary,
          results: fusedResults,
          // `total` is the size of the returned set (search-helpers.ts:719),
          // not a corpus count — it has to follow the fused list or the
          // response contradicts itself.
          total: fusedResults.length,
          translated_query: translation.query,
          collections_searched: searchedByEither(primary, translatedLeg),
        };
        // The translated leg may have read what this reason says was not searched.
        if (primary.status_reason && primary.status_reason !== translatedLeg.status_reason) {
          failurePrefix = 'Original query: ';
          primary.status_reason = failurePrefix + primary.status_reason;
        }
      }
    }
    stampTranslation(primary, translationOutcome);
    // What follows an empty answer builds on the miss of the ORIGINAL query. A
    // translated leg that failed does not stop it, but it may be the one that had the
    // hits, and an answer without any says so. A failure told already is not repeated.
    const originalFailure = original.response.status_reason;
    let established = missIsEstablished(mode, collectionsToSearch, original.failures);
    if (translatedFailure && translatedFailure !== originalFailure && askedHits(primary) === 0) {
      addUncertainty(primary, `Translated query: ${translatedFailure}`);
    }

    // Only `projects` has branches. Any other collection would get the request it has
    // already answered, and a failure then would put a certain miss in doubt.
    const searchedBranch = collectionsToSearch.includes(PROJECTS_COLLECTION)
      ? concreteEffective
      : undefined;
    // Auto-widen on empty (parity with grep / search_exact): a branch-scoped
    // semantic search that finds nothing may be missing content the daemon
    // tagged under another branch (a file unchanged on the current branch stays
    // indexed under the branch it was last modified on). Re-run across ALL
    // branches, REUSING the embeddings (no re-embed — same dense/sparse vectors).
    // Fires ONLY for a concrete project-scoped branch and ONLY when zero CODE
    // results were found, so good branch-scoped results are never diluted. Never
    // crosses the tenant boundary — currentProjectId still filters the tenant,
    // only branch widens. Not while the miss is a guess: the semantic half would
    // fail again, and the note would claim that this branch has no match.
    if (
      established &&
      askedHits(primary) === 0 &&
      scope === 'project' &&
      searchedBranch &&
      currentProjectId
    ) {
      const { response: widened, failures } = await runLeg(
        applyEffectiveBranch(options, '*'),
        undefined,
        vectors,
        [PROJECTS_COLLECTION]
      );
      established = missIsEstablished(mode, collectionsToSearch, failures);
      const failedBefore = original.failures.filter((f) => f.collection === PROJECTS_COLLECTION);
      const failedElsewhere = original.failures.filter((f) => !failedBefore.includes(f));
      // Other branches' copies of files this branch deleted or changed are
      // not this branch's content (see guardWidened); notes pass untouched.
      const guarded = await guardWidened(
        widened.results.filter((x) => x.collection !== SCRATCHPAD_COLLECTION),
        fallbackGuard,
        (r) => (r.metadata['relative_path'] ?? r.metadata['file_path']) as string | undefined,
        failedBefore.length > 0 ? (r): unknown => r.metadata['branch'] : undefined
      );
      // The retry read what the first pass lost on this branch. But one hit stands for all
      // the copies of a file, so a copy that was withheld may have hidden this branch's own.
      const stillLost = guarded.withheld > 0 ? original.failures : failedElsewhere;
      if (widened.status_reason && widened.status_reason !== describeFailures(failedBefore)) {
        addUncertainty(
          primary,
          `No match on branch "${searchedBranch}". The automatic retry on all branches did not ` +
            `complete: ${widened.status_reason}`
        );
      }
      if (guarded.withheld > 0) {
        const kept = new Set(guarded.kept);
        widened.results = widened.results.filter(
          (x) => x.collection === SCRATCHPAD_COLLECTION || kept.has(x)
        );
        if (askedHits(widened) === 0) {
          const withheld = withheldNote(guarded.withheld, searchedBranch);
          primary.hint = primary.hint ? `${primary.hint} ${withheld}` : withheld;
          return primary;
        }
      }
      if (askedHits(widened) > 0) {
        let note = `No semantic matches on branch "${searchedBranch}" — widened to all branches; results may be from another indexed branch.`;
        if (guarded.withheld > 0) note += ` ${withheldNote(guarded.withheld, searchedBranch)}`;
        widened.hint = widened.hint ? `${widened.hint} ${note}` : note;
        widened.collections_searched = searchedByEither(primary, widened);
        if (stillLost.length > 0) {
          widened.status = 'uncertain';
          widened.status_reason = failurePrefix + describeFailures([...failures, ...stillLost]);
        }
        // The widen re-runs the ORIGINAL query only — it is given the original
        // query's vectors — so these results come from one leg even
        // when translation ran. Carry `translated_query` through anyway: it
        // reports that a translation was made, and dropping it here would have
        // the response deny work the caller was already told about on the
        // non-widened path. Re-running both legs widened is deliberately not
        // done: this fires only when the fused result was already empty, and it
        // would double the cost of an already-degraded path.
        if (translation.query !== null) widened.translated_query = translation.query;
        stampTranslation(widened, translationOutcome);
        return widened;
      }
    }

    // Still empty (any branch-widen also came back empty): diagnose WHY, with the
    // same shared probes grep/exact use (CLAUDE.md shared-behavior rule) — in
    // 'semantic' mode so a well-formed pathGlob over relevant-less files is NOT
    // falsely blamed as malformed (the 1b fork), and a not-yet-indexed branch is
    // named. Only for a project-scoped miss with a tenant resolved, and only while it
    // is established: otherwise the failure is the explanation. The probe re-runs the
    // SAME scope sans path filter, REUSING the embeddings (no re-embed), and leaves out
    // the collections that could not be read at all, which would only fail or hang again.
    if (established && askedHits(primary) === 0 && scope === 'project' && currentProjectId) {
      const diagnosis = await diagnoseEmptyResult({
        tenantId: currentProjectId,
        branch: searchedBranch,
        pathGlob: options.pathGlob,
        pathExclude: options.pathExclude,
        searchDbReader: this.searchDbReader,
        mode: 'semantic',
        countWithoutPathFilter: async () => {
          const probeOptions: SearchOptions = { ...effectiveOptions };
          delete probeOptions.pathGlob;
          delete probeOptions.pathExclude;
          const { response: probe } = await runLeg(
            probeOptions,
            fallbackBranch,
            vectors,
            readCollections(collectionsToSearch, original.failures)
          );
          return Math.min(askedHits(probe), EMPTY_DIAGNOSIS_PROBE_LIMIT);
        },
      });
      if (diagnosis) primary.hint = primary.hint ? `${primary.hint} ${diagnosis}` : diagnosis;
    }
    return primary;
  }

  private async runSearchCollections(
    options: SearchOptions,
    mode: import('./search-types.js').SearchMode,
    limit: number,
    scope: import('./search-types.js').SearchScope,
    collectionsToSearch: string[],
    currentProjectId: string | undefined,
    basePoints: string[] | undefined,
    fallbackBranch: string | undefined,
    vectors: QueryVectors
  ): ReturnType<typeof searchAllCollections> {
    const scoreThreshold = options.scoreThreshold ?? DEFAULT_SCORE_THRESHOLD;
    return searchAllCollections(this.qdrantClient, {
      stateManager: this.stateManager,
      collectionsToSearch,
      scope,
      currentProjectId,
      basePoints,
      branch: options.branch,
      fallbackBranch,
      fileType: options.fileType,
      libraryName: options.libraryName,
      tag: options.tag,
      tags: options.tags,
      options,
      mode,
      denseEmbedding: vectors.denseEmbedding,
      sparseVector: vectors.sparseVector,
      limit,
      scoreThreshold,
    });
  }

  private async runSearchAndFinalize(
    options: SearchOptions,
    mode: SearchMode,
    limit: number,
    scope: SearchScope,
    collectionsToSearch: string[],
    currentProjectId: string | undefined,
    basePoints: string[] | undefined,
    fallbackBranch: string | undefined,
    vectors: QueryVectors
  ): Promise<SearchLeg> {
    // Project-memory recall lane: enabled only for the default project scope,
    // when not targeting an explicit collection, with the lane on and a tenant
    // resolved. Resolve its tenant up front so the lane runs CONCURRENTLY with
    // the main collection fan-out — it reuses the same embeddings, so there is
    // no reason to serialize it behind the code search. `undefined` skips the
    // lane (resolves to []); failures inside the lane also degrade to [].
    const offset = Math.max(0, options.offset ?? 0);
    // Over-fetch the [offset, offset+limit] window (+1 probe so finalize can set
    // next_offset), then slice the page post-fusion in finalizeResults.
    const fetchLimit = limit + offset + 1;
    const laneProjectId =
      scope === 'project' &&
      !options.collection &&
      scratchpadLaneEnabled(options.includeScratchpad) &&
      offset === 0
        ? currentProjectId
        : undefined;
    const [collectionsResult, scratchpadHits] = await Promise.all([
      this.runSearchCollections(
        options,
        mode,
        fetchLimit,
        scope,
        collectionsToSearch,
        currentProjectId,
        basePoints,
        fallbackBranch,
        vectors
      ),
      laneProjectId
        ? searchScratchpadLane(this.qdrantClient, {
            projectId: laneProjectId,
            mode,
            denseEmbedding: vectors.denseEmbedding,
            sparseVector: vectors.sparseVector,
            scoreThreshold: options.scoreThreshold ?? DEFAULT_SCORE_THRESHOLD,
          })
        : Promise.resolve<SearchResult[]>([]),
    ]);
    const failures = [
      // The vectors were made for the whole search, of which this pass may read a part.
      ...vectors.failures.filter((f) => collectionsToSearch.includes(f.collection)),
      ...collectionsResult.failures,
    ];
    const response = await finalizeResults(this.qdrantClient, this.daemonClient, {
      allResults: collectionsResult.allResults,
      mode,
      limit,
      options,
      query: options.query,
      scope,
      collectionsToSearch: readCollections(collectionsToSearch, failures),
      status: failures.length > 0 ? 'uncertain' : 'ok',
      statusReason: failures.length > 0 ? describeFailures(failures) : undefined,
      currentProjectId,
      scratchpadHits,
    });
    return { response, failures };
  }

  async retrieveParent(parentUnitId: string, collection: string): Promise<ParentContext | null> {
    return retrieveParent(this.qdrantClient, parentUnitId, collection);
  }

  async collectionExists(collectionName: string): Promise<boolean> {
    return collectionExists(this.qdrantClient, collectionName);
  }
}
