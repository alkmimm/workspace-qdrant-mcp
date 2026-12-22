/**
 * List tool implementation — project file and folder structure listing.
 *
 * Reads from the daemon's tracked_files SQLite table to provide
 * tree, summary, and flat views of project structure. Detects submodules
 * from watch_folders and marks them with [submodule: repoName].
 */

import { randomUUID } from 'node:crypto';
import type { SqliteStateManager } from '../../clients/sqlite-state-manager.js';
import type { ProjectDetector } from '../../utils/project-detector.js';
import type { TrackedFileEntry } from '../../clients/tracked-files-queries/index.js';
import type {
  ListOptions,
  ListFormat,
  ListResponse,
  ListStats,
  ComponentSummary,
} from '../list-files-types.js';
import { DEFAULT_DEPTH, MAX_DEPTH, DEFAULT_LIMIT, MAX_LIMIT } from '../list-files-types.js';
import { DEFAULT_MAX_RESPONSE_BYTES } from '../search-types.js';
import { SERVER_VERSION as MCP_SERVER_VERSION } from '../../server-types.js';
import {
  applyEffectiveBranch,
  concreteBranchFilter,
  resolveEffectiveBranch,
  resolveFallbackBranch,
  resolveProjectIdentity,
} from '../branch-scope.js';
import { createFallbackGuard } from '../fallback-guard.js';
import { projectEcho } from '../project-echo.js';
import { listNoMatchMessage } from '../empty-diagnosis.js';
import { SUMMARY_SCAN_CAP, assembleSummaryResponse } from './summary.js';

/**
 * Render the narrowing filters a listing actually applied, as the
 * `name:"value"` fragments {@link listNoMatchMessage} reports back on a zero
 * result.
 *
 * `branch` is deliberately NOT included: it is a default (the caller's current
 * branch), not something they asked for, and counting it as an active filter
 * would mask the genuinely different "nothing indexed here at all" verdict.
 * The message covers branch scoping in prose instead.
 */
function describeListFilters(options: ListOptions, basePath: string): string[] {
  const active: string[] = [];
  if (basePath) active.push(`path:"${basePath}"`);
  if (options.pattern) active.push(`pattern:"${options.pattern}"`);
  if (options.pathExclude) active.push(`pathExclude:"${options.pathExclude}"`);
  if (options.component) active.push(`component:"${options.component}"`);
  if (options.fileType) active.push(`fileType:"${options.fileType}"`);
  if (options.language) active.push(`language:"${options.language}"`);
  if (options.extension) active.push(`extension:"${options.extension}"`);
  if (options.includeTests === false) active.push('includeTests:false');
  return active;
}

/**
 * Approximate per-file byte cost the agent would pay if they ran
 * `ls -R` (or equivalent) over the project tree without the list tool.
 *
 * Per `docs/specs/20-token-economy-instrumentation.md` §3.4 this is the
 * loosest baseline among the four tools — file paths are short and the
 * estimate carries genuine uncertainty. 96 B/path is a generous middle
 * ground (typical relative paths fall in the 40-120 B range with the
 * trailing newline / indent overhead).
 */
export const LIST_BYTES_IN_PER_FILE_PROXY = 96;

/**
 * Pure helper: compute `bytes_out` / `bytes_in` for a list response.
 * `bytes_out` is the rendered listing (the actual payload shipped);
 * `bytes_in` approximates the cost of an unshaped `ls -R` over the
 * matching file set.
 *
 * The economy is computed from the FINAL listing — i.e. after the response
 * byte budget in assembleResponse trimmed the page (the "list is bounded by
 * its limit alone" assumption didn't hold: a max-limit page renders past the
 * shared ~24k budget), so bytes_out reflects what actually ships.
 */
export function computeListEconomy(
  listing: string,
  totalMatching: number
): { bytesOut: number; bytesIn: number } {
  const bytesOut = listing.length;
  const bytesIn = Math.max(bytesOut, totalMatching * LIST_BYTES_IN_PER_FILE_PROXY);
  return { bytesOut, bytesIn };
}
import {
  detectComponents,
  componentMatchesFilter,
  type ComponentMap,
} from '../../utils/component-detector/index.js';
import { buildTree } from './tree-builder.js';
import type { SubmoduleEntry } from '../../clients/tracked-files-queries/index.js';
import { renderTree, renderFlat } from './renderers.js';
import { countFolders } from './filters.js';

// Re-export types for consumers
export type { ListOptions, ListResponse } from '../list-files-types.js';

// Re-export utilities used by tests
export { buildTree } from './tree-builder.js';
export { renderTree, renderSummary, renderFlat } from './renderers.js';

/**
 * List tool for project file and folder structure
 */
export class ListFilesTool {
  private readonly stateManager: SqliteStateManager;
  private readonly projectDetector: ProjectDetector;

  constructor(stateManager: SqliteStateManager, projectDetector: ProjectDetector) {
    this.stateManager = stateManager;
    this.projectDetector = projectDetector;
  }

  private buildListStats(
    pageFiles: TrackedFileEntry[],
    submodules: SubmoduleEntry[],
    basePath: string,
    truncated: boolean,
    totalMatching: number,
    componentSummaries: ComponentSummary[] | undefined
  ): ListStats {
    const languageSet = new Set<string>();
    for (const f of pageFiles) {
      if (f.language) languageSet.add(f.language);
    }
    const stats: ListStats = {
      files: pageFiles.length,
      folders: countFolders(buildTree(pageFiles, submodules, basePath)),
      languages: Array.from(languageSet).sort(),
      truncated,
      totalMatching,
    };
    if (componentSummaries) stats.components = componentSummaries;
    return stats;
  }

  async list(options: ListOptions): Promise<ListResponse> {
    const format: ListFormat = options.format ?? 'tree';
    const depth = Math.min(Math.max(options.depth ?? DEFAULT_DEPTH, 1), MAX_DEPTH);
    const limit = Math.min(Math.max(options.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
    const basePath = options.path ?? '';

    const startTime = Date.now();
    const eventId = randomUUID();
    const identity = await resolveProjectIdentity(
      this.projectDetector,
      options.projectId,
      true,
      this.stateManager
    );
    const projectId = identity.projectId;
    if (!projectId) {
      this.logListStart(
        eventId,
        basePath,
        format,
        limit,
        options.projectId,
        options.branch,
        options
      );
      const response = errorResponse(
        identity.problem ??
          'Could not detect the project. Pass `cwd` (to auto-detect the project) or the `projectId` parameter.',
        basePath,
        format
      );
      this.finishList(
        eventId,
        response,
        startTime,
        identity.problem ? 'unknown_project' : 'unresolved_project'
      );
      return response;
    }

    const watchFolderId = this.stateManager.getWatchFolderIdByTenantId(projectId);
    if (!watchFolderId) {
      this.logListStart(eventId, basePath, format, limit, projectId, options.branch, options);
      const response = errorResponse(
        'Project not found in database. Has the daemon indexed it?',
        basePath,
        format
      );
      this.finishList(eventId, response, startTime, 'unknown_project');
      return response;
    }

    const projectPath = identity.projectPath ?? null;
    const effectiveBranch = resolveEffectiveBranch({
      explicitBranch: options.branch,
      scope: 'project',
      projectId,
      projectPath: projectPath ?? undefined,
    });
    this.logListStart(eventId, basePath, format, limit, projectId, effectiveBranch, options);
    const effectiveOptions = applyEffectiveBranch(options, effectiveBranch);
    // On a feature branch, also surface base-branch files that are unchanged
    // there (the daemon only tags changed files under a feature branch). The
    // base branch is the branch the daemon tagged the bulk under, read from
    // the data — not git's local default, which can differ.
    const concreteEffective = concreteBranchFilter(effectiveBranch);
    const baseBranch = concreteEffective
      ? this.stateManager.getBaseBranch(watchFolderId, concreteEffective)
      : null;
    const fallbackBranch = resolveFallbackBranch({ effectiveBranch, baseBranch });
    // The trunk fills in only paths whose copy IS the branch's: git's changed
    // set between the tips is refused in SQL (the "branch already has it"
    // half of the rule is the query's own NOT IN) — see fallback-guard.
    const fallbackGuard = createFallbackGuard({
      stateManager: this.stateManager,
      watchFolderId,
      projectRoot: projectPath ?? undefined,
      branch: concreteEffective,
      fallbackBranch,
    });
    const scopedOptions = fallbackBranch
      ? {
          ...effectiveOptions,
          fallbackBranch,
          fallbackRefusedPaths: (await fallbackGuard?.refusedPaths()) ?? [],
        }
      : effectiveOptions;

    const response = this.buildListResult(
      scopedOptions,
      watchFolderId,
      projectPath,
      basePath,
      format,
      depth,
      limit
    );
    if (response.success) {
      // Read-side project echo (shared with search/grep/retrieve/graph): the
      // tenant listed and how it was resolved. `projectPath` is already a field.
      const echo = projectEcho(identity, options.projectId);
      if (echo.project_id) response.project_id = echo.project_id;
      if (echo.project_source) response.project_source = echo.project_source;
      // A zero-row listing used to be reported as `listing: ""` and nothing
      // else — indistinguishable from an unindexed project, whatever the
      // cause. Attached at this single exit so both the paged (tree/flat) and
      // the whole-project `summary` path get it.
      if (response.stats.totalMatching === 0) {
        response.hint = listNoMatchMessage(describeListFilters(options, basePath));
      }
    }
    this.finishList(eventId, response, startTime);
    return response;
  }

  private logListStart(
    eventId: string,
    basePath: string,
    format: ListFormat,
    limit: number,
    projectId: string | undefined,
    branch: string | undefined,
    options: ListOptions
  ): void {
    this.stateManager.logSearchEvent({
      id: eventId,
      actor: 'claude',
      tool: 'mcp_qdrant',
      op: 'list',
      queryText: basePath || '.',
      topK: limit,
      projectId,
      filters: {
        format: format !== 'tree' ? format : undefined,
        branch: concreteBranchFilter(branch) || undefined,
        pattern: options.pattern,
        path_exclude: options.pathExclude,
        component: options.component,
        file_type: options.fileType,
        language: options.language,
        extension: options.extension,
        include_tests: options.includeTests === false ? false : undefined,
      },
    });
  }

  /** Record post-execution metrics for a list call. */
  private finishList(
    eventId: string,
    response: ListResponse,
    startTime: number,
    outcome?: string
  ): void {
    const totalMatching = response.stats?.totalMatching ?? 0;
    const economy = computeListEconomy(response.listing, totalMatching);
    const latencyMs = Date.now() - startTime;
    this.stateManager.updateSearchEvent(eventId, {
      resultCount: response.stats?.files ?? 0,
      latencyMs,
      ...(outcome !== undefined ? { outcome } : {}),
    });
    this.stateManager.updateSearchEventEconomy(eventId, {
      bytesIn: economy.bytesIn,
      bytesOut: economy.bytesOut,
      hitsTruncated: 0,
      shapeMode: 'none',
      toolVersion: MCP_SERVER_VERSION,
    });
  }

  private buildListResult(
    options: ListOptions,
    watchFolderId: string,
    projectPath: string | null,
    basePath: string,
    format: ListFormat,
    depth: number,
    limit: number
  ): ListResponse {
    const { components, componentSummaries } = this.resolveComponents(watchFolderId, projectPath);

    // Resolve component filter to SQL-level base paths before querying
    const componentBasePaths = resolveComponentBasePaths(options.component, components);

    const { files, totalMatching } = this.queryFiles(
      options,
      watchFolderId,
      basePath,
      componentBasePaths
    );
    if (!files) return errorResponse('Database unavailable', basePath, format);

    const submodules = this.stateManager.listSubmodules(watchFolderId).data;

    if (format === 'summary') {
      return assembleSummaryResponse({
        files,
        submodules,
        basePath,
        depth,
        // The raw option: summary clamps entries to its own bound, not MAX_LIMIT.
        requestedLimit: options.limit,
        totalMatching,
        projectPath,
        componentSummaries,
        options,
        partialScan: files.length >= SUMMARY_SCAN_CAP,
      });
    }

    return this.assembleResponse(
      files,
      submodules,
      basePath,
      format,
      depth,
      limit,
      totalMatching,
      projectPath,
      componentSummaries,
      options
    );
  }

  private assembleResponse(
    pageFiles: TrackedFileEntry[],
    submodules: SubmoduleEntry[],
    basePath: string,
    format: ListFormat,
    depth: number,
    limit: number,
    totalMatching: number,
    projectPath: string | null,
    componentSummaries: ComponentSummary[] | undefined,
    options: ListOptions
  ): ListResponse {
    let effectiveFiles = pageFiles;
    let budgetDropped = 0;
    let { listing, renderedCount } = renderFiles(
      effectiveFiles,
      submodules,
      basePath,
      format,
      depth,
      limit
    );
    // Response byte budget (shared semantics with search/grep/scratchpad —
    // list was the last read surface without one; a max-limit page can render
    // well past the ~24k budget). Files arrive in relativePath order (the
    // keyset-cursor order), so bisect the largest PREFIX whose rendering fits
    // and resume the cursor at the first dropped entry: budget pagination is
    // lossless. Bisection re-renders in memory over <=MAX_LIMIT entries
    // (~9 probes worst case) — cheap.
    const budget = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    if (budget > 0 && listing.length > budget && pageFiles.length > 1) {
      let lo = 1; // always keep at least one entry
      let hi = pageFiles.length - 1;
      let best = 1;
      let bestRender = renderFiles(
        pageFiles.slice(0, 1),
        submodules,
        basePath,
        format,
        depth,
        limit
      );
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const probe = renderFiles(
          pageFiles.slice(0, mid),
          submodules,
          basePath,
          format,
          depth,
          limit
        );
        if (probe.listing.length <= budget) {
          best = mid;
          bestRender = probe;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      effectiveFiles = pageFiles.slice(0, best);
      budgetDropped = pageFiles.length - best;
      listing = bestRender.listing;
      renderedCount = bestRender.renderedCount;
    }
    // truncated: rendered fewer than the page (render limit hit within page)
    const truncated = renderedCount < effectiveFiles.length;
    // next_token: more pages beyond the fetch window, or a budget-dropped tail
    // (the cursor is the last INCLUDED path — keyset "after" — so the next
    // page starts exactly at the first dropped entry).
    const pageSize = options.pageSize ?? limit;
    const hasNextPage = pageFiles.length >= pageSize;
    const lastFile = effectiveFiles.at(-1);
    const nextToken =
      (hasNextPage || budgetDropped > 0) && lastFile !== undefined
        ? Buffer.from(lastFile.relativePath).toString('base64')
        : undefined;
    const finalListing =
      truncated || nextToken
        ? `${listing}\n... (truncated, ${totalMatching} total files match)`
        : listing;

    const response: ListResponse = {
      success: true,
      projectPath,
      basePath: basePath || '.',
      format,
      listing: finalListing,
      stats: this.buildListStats(
        effectiveFiles,
        submodules,
        basePath,
        truncated || !!nextToken,
        totalMatching,
        componentSummaries
      ),
    };
    if (nextToken) response.next_token = nextToken;
    if (budgetDropped > 0) {
      response.budget_truncated = { dropped: budgetDropped };
      response.message =
        `Response byte budget dropped ${budgetDropped} trailing entr${budgetDropped === 1 ? 'y' : 'ies'} ` +
        `from this page — continue with cursor (next_token resumes at the first dropped entry), ` +
        `narrow with path/pattern, or raise maxResponseBytes.`;
    }
    return response;
  }

  private queryFiles(
    options: ListOptions,
    watchFolderId: string,
    basePath: string,
    componentBasePaths: string[] | undefined
  ): { files: TrackedFileEntry[] | null; totalMatching: number } {
    // Decode cursor: it's a base64-encoded relativePath from a prior response.
    const afterPath = options.cursor
      ? Buffer.from(options.cursor, 'base64').toString('utf8')
      : undefined;

    // `summary` aggregates over EVERY matching file (see ./summary.ts): one
    // path-only scan up to SUMMARY_SCAN_CAP, no cursor. tree/flat stay paged.
    const scanAll = options.format === 'summary';
    const pageSize = scanAll
      ? SUMMARY_SCAN_CAP
      : Math.min(Math.max(options.pageSize ?? options.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);

    const baseOpts: Parameters<typeof this.stateManager.listTrackedFiles>[0] = { watchFolderId };
    if (basePath) baseOpts.path = basePath;
    if (options.fileType) baseOpts.fileType = options.fileType;
    if (options.language) baseOpts.language = options.language;
    if (options.extension) baseOpts.extension = options.extension;
    if (options.includeTests !== undefined) baseOpts.includeTests = options.includeTests;
    if (options.pattern) baseOpts.glob = options.pattern;
    if (options.pathExclude) baseOpts.excludeGlob = options.pathExclude;
    const branch = concreteBranchFilter(options.branch);
    if (branch) baseOpts.branch = branch;
    if (branch && options.fallbackBranch) {
      baseOpts.fallbackBranch = options.fallbackBranch;
      if (options.fallbackRefusedPaths)
        baseOpts.fallbackRefusedPaths = options.fallbackRefusedPaths;
    }
    if (componentBasePaths && componentBasePaths.length > 0)
      baseOpts.componentBasePaths = componentBasePaths;

    // Paginated fetch: add cursor and page-size limit
    const pageOpts = { ...baseOpts, limit: pageSize };
    if (afterPath && !scanAll) pageOpts.afterPath = afterPath;

    const filesResult = this.stateManager.listTrackedFiles(pageOpts);
    if (filesResult.status === 'degraded') {
      return { files: null, totalMatching: 0 };
    }

    // Accurate total: COUNT(*) with all filters except the cursor. A summary
    // scan that stayed under its cap already holds every matching row, so the
    // count (and its search.db fallback pass) is only paid when paging or when
    // the scan hit the cap.
    const totalMatching =
      scanAll && filesResult.data.length < SUMMARY_SCAN_CAP
        ? filesResult.data.length
        : this.stateManager.countTrackedFiles(baseOpts);

    return { files: filesResult.data, totalMatching };
  }

  private resolveComponents(
    watchFolderId: string,
    projectPath: string | null
  ): { components: ComponentMap | undefined; componentSummaries: ComponentSummary[] | undefined } {
    const dbComponents = this.stateManager.listProjectComponents(watchFolderId);
    if (dbComponents.status === 'ok' && dbComponents.data.length > 0) {
      const components: ComponentMap = new Map();
      for (const entry of dbComponents.data) {
        components.set(entry.componentName, {
          id: entry.componentName,
          basePath: entry.basePath,
          patterns: [`${entry.basePath}/**`],
          source: entry.source as 'cargo' | 'npm' | 'directory',
        });
      }
      const componentSummaries = dbComponents.data.map((c) => ({
        id: c.componentName,
        basePath: c.basePath,
        source: c.source as ComponentSummary['source'],
      }));
      return { components, componentSummaries };
    }
    if (projectPath) {
      const components = detectComponents(projectPath);
      if (components.size > 0) {
        const componentSummaries = Array.from(components.values()).map((c) => ({
          id: c.id,
          basePath: c.basePath,
          source: c.source,
        }));
        return { components, componentSummaries };
      }
    }
    return { components: undefined, componentSummaries: undefined };
  }
}

function errorResponse(message: string, basePath: string, format: ListFormat): ListResponse {
  return {
    success: false,
    projectPath: null,
    basePath: basePath || '.',
    format,
    listing: '',
    stats: { files: 0, folders: 0, languages: [], truncated: false, totalMatching: 0 },
    message,
  };
}

/**
 * Resolve component filter to a list of base paths for SQL pushdown.
 *
 * Returns `undefined` when no component filter applies (all files pass).
 * Returns an empty array when the component name is provided but no
 * matching component is found (zero files should match).
 */
function resolveComponentBasePaths(
  component: string | undefined,
  components: ComponentMap | undefined
): string[] | undefined {
  if (!component) return undefined;
  if (!components || components.size === 0) return [];
  const basePaths: string[] = [];
  for (const info of components.values()) {
    if (componentMatchesFilter(info.id, component)) {
      basePaths.push(info.basePath);
    }
  }
  return basePaths;
}

function renderFiles(
  files: TrackedFileEntry[],
  submodules: SubmoduleEntry[],
  basePath: string,
  format: ListFormat,
  depth: number,
  limit: number
): { listing: string; renderedCount: number } {
  const root = buildTree(files, submodules, basePath);
  // `summary` never reaches here: buildListResult routes it to summary.ts.
  switch (format) {
    case 'flat': {
      const { text, count } = renderFlat(files, limit);
      return { listing: text, renderedCount: count };
    }
    default: {
      const { text, count } = renderTree(root, depth, limit);
      return { listing: text, renderedCount: count };
    }
  }
}
