/**
 * SQLite state manager for TypeScript MCP server
 *
 * Thin facade over domain-specific query modules. Provides access to the
 * unified_queue and watch_folders tables with graceful degradation.
 *
 * IMPORTANT: Per ADR-003, the Rust daemon owns the SQLite database and schema.
 * This client reads from SQLite directly and sends all mutations via gRPC
 * to the daemon. It must NOT create tables or run migrations.
 */

import Database, { type Database as DatabaseType } from 'better-sqlite3';
import { existsSync } from 'node:fs';
import { getDatabasePath } from '../utils/paths.js';

import type {
  UnifiedQueueItem,
  QueueItemType,
  QueueOperation,
  QueueStatus,
  QueueStats,
  RegisteredProject,
  ContentPayload,
  RulesPayload,
  LibraryPayload,
} from '../types/state.js';
import { PRIORITY_LOW } from '../common/native-bridge.js';
import type { DaemonClient } from './daemon-client.js';

// Re-export types for consumers
export type {
  UnifiedQueueItem,
  QueueItemType,
  QueueOperation,
  QueueStatus,
  QueueStats,
  RegisteredProject,
  ContentPayload,
  RulesPayload,
  LibraryPayload,
};

// Re-export payload builder functions
export {
  generateIdempotencyKey,
  buildContentPayload,
  buildRulesPayload,
  buildLibraryPayload,
  VALID_ITEM_TYPES,
  VALID_OPERATIONS,
} from './queue-payload-builders.js';

// Import delegate modules
import * as queueOps from './queue-operations.js';
import * as projectQueries from './project-queries.js';
import * as searchEventQueries from './search-event-queries.js';
import * as tagQueries from './tag-queries.js';
import * as instanceQueries from './instance-queries.js';
import * as rulesMirrorQueries from './rules-mirror-queries.js';
import * as scratchpadMirrorQueries from './scratchpad-mirror-queries.js';
import * as trackedFilesQueries from './tracked-files-queries/index.js';

// Re-export delegate types
export type { SearchEventInput, SearchEventUpdate } from './search-event-queries.js';
export type { RulesMirrorEntry } from './rules-mirror-queries.js';
export type {
  TrackedFileEntry,
  ChunkCandidateEntry,
  SubmoduleEntry,
  ComponentEntry,
  ListTrackedFilesOptions,
  ListChunkCandidatesOptions,
} from './tracked-files-queries/index.js';

const DEFAULT_DB_PATH = getDatabasePath();

export interface SqliteStateManagerConfig {
  dbPath?: string;
}

export interface EnqueueResult {
  queueId: string;
  isNew: boolean;
  idempotencyKey: string;
}

export interface DegradedQueryResult<T> {
  data: T;
  status: 'ok' | 'degraded';
  reason?:
    | 'database_not_found'
    | 'table_not_found'
    | 'database_error'
    | 'daemon_unavailable'
    | 'daemon_error';
  message?: string;
}

export interface StateBranchCoverage {
  watches: Array<{
    tenant_id: string;
    path: string;
    collection: string;
    is_active: number;
    is_paused: number;
    last_scan: string | null;
  }>;
  queue: Array<{
    tenant_id: string;
    branch: string;
    status: string;
    item_type: string;
    op: string;
    count: number;
  }>;
  tracked: Array<{
    tenant_id: string;
    branch: string;
    files: number;
    chunks: number;
  }>;
}

/**
 * SQLite state manager for MCP server
 *
 * Provides synchronous access to the daemon's SQLite database.
 * Uses better-sqlite3 for fast, synchronous operations.
 */
export class SqliteStateManager {
  private db: DatabaseType | null = null;
  private readonly dbPath: string;
  private initialized = false;
  private daemonClient: DaemonClient | null = null;

  constructor(config: SqliteStateManagerConfig = {}) {
    this.dbPath = config.dbPath ?? DEFAULT_DB_PATH;
  }

  /** Set the daemon client for gRPC write operations. */
  setDaemonClient(client: DaemonClient | null): void {
    this.daemonClient = client;
  }

  // ── Core lifecycle ────────────────────────────────────────────────────

  initialize(): DegradedQueryResult<boolean> {
    if (this.initialized) return { data: true, status: 'ok' };

    if (!existsSync(this.dbPath)) {
      return {
        data: false,
        status: 'degraded',
        reason: 'database_not_found',
        message: `Database not found at ${this.dbPath}. Daemon has not initialized yet.`,
      };
    }

    try {
      this.db = new Database(this.dbPath, { readonly: true, fileMustExist: true });
      this.initialized = true;
      return { data: true, status: 'ok' };
    } catch (error) {
      return {
        data: false,
        status: 'degraded',
        reason: 'database_error',
        message: `Failed to open database: ${error instanceof Error ? error.message : 'Unknown error'}`,
      };
    }
  }

  close(): void {
    if (this.db) {
      this.db.close();
      this.db = null;
      this.initialized = false;
    }
  }

  isConnected(): boolean {
    return this.initialized && this.db !== null;
  }

  getDatabasePath(): string {
    return this.dbPath;
  }

  // ── Unified Queue (delegated) ─────────────────────────────────────────

  enqueueUnified(
    itemType: QueueItemType,
    op: QueueOperation,
    tenantId: string,
    collection: string,
    payload: Record<string, unknown>,
    priority = PRIORITY_LOW,
    branch = 'main',
    metadata?: Record<string, unknown>
  ): Promise<DegradedQueryResult<EnqueueResult | null>> {
    return queueOps.enqueueUnified(
      this.daemonClient,
      itemType,
      op,
      tenantId,
      collection,
      payload,
      priority,
      branch,
      metadata
    );
  }

  getQueueStats(): DegradedQueryResult<QueueStats | null> {
    return queueOps.getQueueStats(this.db);
  }

  getBranchCoverage(tenantId?: string): DegradedQueryResult<StateBranchCoverage | null> {
    const init = this.initialize();
    if (init.status !== 'ok' || !this.db) {
      const degraded: DegradedQueryResult<StateBranchCoverage | null> = {
        data: null,
        status: 'degraded',
        message: init.message ?? 'Database not initialized',
      };
      if (init.reason) degraded.reason = init.reason;
      return degraded;
    }

    const watchWhere = tenantId
      ? 'WHERE tenant_id = @tenantId AND collection = @collection'
      : 'WHERE collection = @collection';
    const scopedWhere = tenantId ? 'WHERE tenant_id = @tenantId' : '';
    const trackedWhere = tenantId ? 'WHERE wf.tenant_id = @tenantId' : '';
    const params = tenantId ? { tenantId, collection: 'projects' } : { collection: 'projects' };

    try {
      const watches = this.db
        .prepare(
          `
        SELECT tenant_id, path, collection, is_active, is_paused, last_scan
        FROM watch_folders
        ${watchWhere}
        ORDER BY path
      `
        )
        .all(params) as StateBranchCoverage['watches'];

      const queue = this.db
        .prepare(
          `
        SELECT tenant_id, COALESCE(branch, '(none)') AS branch, status, item_type, op, COUNT(*) AS count
        FROM unified_queue
        ${scopedWhere}
        GROUP BY tenant_id, branch, status, item_type, op
        ORDER BY tenant_id, branch, status, item_type, op
      `
        )
        .all(tenantId ? { tenantId } : {}) as StateBranchCoverage['queue'];

      const tracked = this.db
        .prepare(
          `
        SELECT
          wf.tenant_id,
          COALESCE(NULLIF(j.value, ''), '(none)') AS branch,
          COUNT(*) AS files,
          COALESCE(SUM(tf.chunk_count), 0) AS chunks
        FROM tracked_files tf
        JOIN watch_folders wf ON tf.watch_folder_id = wf.watch_id
        LEFT JOIN json_each(tf.branches) j
        ${trackedWhere}
        GROUP BY wf.tenant_id, branch
        ORDER BY wf.tenant_id, branch
      `
        )
        .all(tenantId ? { tenantId } : {}) as StateBranchCoverage['tracked'];

      return { data: { watches, queue, tracked }, status: 'ok' };
    } catch (error) {
      return {
        data: null,
        status: 'degraded',
        reason: 'database_error',
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // ── Project queries (delegated) ───────────────────────────────────────

  getProjectByPath(projectPath: string): ReturnType<typeof projectQueries.getProjectByPath> {
    return projectQueries.getProjectByPath(this.db, projectPath);
  }

  getProjectById(projectId: string): ReturnType<typeof projectQueries.getProjectById> {
    return projectQueries.getProjectById(this.db, projectId);
  }

  listActiveProjects(): ReturnType<typeof projectQueries.listActiveProjects> {
    return projectQueries.listActiveProjects(this.db);
  }

  listAllProjects(): ReturnType<typeof projectQueries.listAllProjects> {
    return projectQueries.listAllProjects(this.db);
  }

  // ── Search event instrumentation (delegated) ──────────────────────────

  logSearchEvent(event: searchEventQueries.SearchEventInput): void {
    searchEventQueries.logSearchEvent(this.daemonClient, event);
  }

  updateSearchEvent(eventId: string, update: searchEventQueries.SearchEventUpdate): void {
    searchEventQueries.updateSearchEvent(this.daemonClient, eventId, update);
  }

  updateSearchEventEconomy(
    eventId: string,
    update: searchEventQueries.SearchEventEconomyInput
  ): void {
    searchEventQueries.updateSearchEventEconomy(this.daemonClient, eventId, update);
  }

  // ── Tag/basket queries (delegated) ────────────────────────────────────

  getMatchingTags(
    query: string,
    collection: string,
    tenantId?: string
  ): ReturnType<typeof tagQueries.getMatchingTags> {
    return tagQueries.getMatchingTags(this.db, query, collection, tenantId);
  }

  getKeywordBasketsForTags(
    tagIds: number[]
  ): ReturnType<typeof tagQueries.getKeywordBasketsForTags> {
    return tagQueries.getKeywordBasketsForTags(this.db, tagIds);
  }

  listTags(
    collection: string,
    tenantId?: string,
    limit = 50
  ): ReturnType<typeof tagQueries.listTags> {
    return tagQueries.listTags(this.db, collection, tenantId, limit);
  }

  getTagHierarchy(
    collection: string,
    tenantId?: string
  ): ReturnType<typeof tagQueries.getTagHierarchy> {
    return tagQueries.getTagHierarchy(this.db, collection, tenantId);
  }

  // ── Instance-aware queries (delegated) ────────────────────────────────

  getWatchFolderIdByTenantId(
    tenantId: string
  ): ReturnType<typeof instanceQueries.getWatchFolderIdByTenantId> {
    return instanceQueries.getWatchFolderIdByTenantId(this.db, tenantId);
  }

  countCloneInstancesByTenantId(
    tenantId: string
  ): ReturnType<typeof instanceQueries.countCloneInstancesByTenantId> {
    return instanceQueries.countCloneInstancesByTenantId(this.db, tenantId);
  }

  getActiveBasePoints(
    watchFolderId: string,
    includeSubmodules = false
  ): ReturnType<typeof instanceQueries.getActiveBasePoints> {
    return instanceQueries.getActiveBasePoints(this.db, watchFolderId, includeSubmodules);
  }

  // ── Rules mirror (delegated) ──────────────────────────────────────────

  upsertRulesMirror(entry: rulesMirrorQueries.RulesMirrorEntry): void {
    rulesMirrorQueries.upsertRulesMirror(this.daemonClient, entry);
  }

  deleteRulesMirror(ruleId: string): void {
    rulesMirrorQueries.deleteRulesMirror(this.daemonClient, ruleId);
  }

  listRulesMirror(
    scope?: string,
    tenantId?: string,
    limit = 50,
    includeGlobal = false
  ): ReturnType<typeof rulesMirrorQueries.listRulesMirror> {
    return rulesMirrorQueries.listRulesMirror(this.db, scope, tenantId, limit, includeGlobal);
  }

  // ── Scratchpad mirror (delegated) ──────────────────────────────────────

  upsertScratchpadMirror(entry: scratchpadMirrorQueries.ScratchpadMirrorEntry): void {
    scratchpadMirrorQueries.upsertScratchpadMirror(this.daemonClient, entry);
  }

  deleteScratchpadMirror(scratchpadId: string): void {
    scratchpadMirrorQueries.deleteScratchpadMirror(this.daemonClient, scratchpadId);
  }

  listScratchpadMirror(
    tenantId?: string,
    limit = 100
  ): ReturnType<typeof scratchpadMirrorQueries.listScratchpadMirror> {
    return scratchpadMirrorQueries.listScratchpadMirror(this.db, tenantId, limit);
  }

  // ── Tracked files (delegated) ──────────────────────────────────────────

  listTrackedFiles(
    options: trackedFilesQueries.ListTrackedFilesOptions
  ): ReturnType<typeof trackedFilesQueries.listTrackedFiles> {
    return trackedFilesQueries.listTrackedFiles(this.db, options);
  }

  countTrackedFiles(
    options: Omit<trackedFilesQueries.ListTrackedFilesOptions, 'limit'>
  ): ReturnType<typeof trackedFilesQueries.countTrackedFiles> {
    return trackedFilesQueries.countTrackedFiles(this.db, options);
  }

  /**
   * Branch a read on `effectiveBranch` should widen to, or `null` when it is
   * already the project's trunk and must not widen (see the query's docs).
   */
  getBaseBranch(watchFolderId: string, effectiveBranch: string): string | null {
    return trackedFilesQueries.getBaseBranch(this.db, watchFolderId, effectiveBranch);
  }

  /** Which of `relativePaths` the index holds under `branch` (any generation). */
  getPathsTrackedOnBranch(
    watchFolderId: string,
    branch: string,
    relativePaths: readonly string[]
  ): Set<string> {
    return trackedFilesQueries.getPathsTrackedOnBranch(
      this.db,
      watchFolderId,
      branch,
      relativePaths
    );
  }

  /** Distinct tracked paths per branch, largest first (best-effort). */
  getTrackedFileCountsByBranch(watchFolderId: string): trackedFilesQueries.BranchFileCount[] {
    return trackedFilesQueries.getTrackedFileCountsByBranch(this.db, watchFolderId);
  }

  /** The tip the index holds `branch` at, when the daemon recorded one. */
  getIndexedBranchTip(watchFolderId: string, branch: string): string | null {
    return trackedFilesQueries.getIndexedBranchTip(this.db, watchFolderId, branch);
  }

  /** Every distinct path the index holds under `branch` (best-effort). */
  getTrackedPathsOnBranch(watchFolderId: string, branch: string): Set<string> {
    return trackedFilesQueries.getTrackedPathsOnBranch(this.db, watchFolderId, branch);
  }

  /** Per branch, the distinct paths it shares with `trunk` (best-effort). */
  getTrunkOverlapByBranch(watchFolderId: string, trunk: string): Map<string, number> | null {
    return trackedFilesQueries.getTrunkOverlapByBranch(this.db, watchFolderId, trunk);
  }

  /** Absolute path → relative_path + is_test + language (best-effort; see docs). */
  getFileAnnotationsByFilePaths(
    watchFolderId: string,
    filePaths: readonly string[]
  ): Map<string, trackedFilesQueries.TrackedFileAnnotation> {
    return trackedFilesQueries.getFileAnnotationsByFilePaths(this.db, watchFolderId, filePaths);
  }

  getIsTestByFilePaths(watchFolderId: string, filePaths: readonly string[]): Map<string, boolean> {
    return trackedFilesQueries.getIsTestByFilePaths(this.db, watchFolderId, filePaths);
  }

  listChunkCandidates(
    options: trackedFilesQueries.ListChunkCandidatesOptions
  ): ReturnType<typeof trackedFilesQueries.listChunkCandidates> {
    return trackedFilesQueries.listChunkCandidates(this.db, options);
  }

  listSubmodules(watchFolderId: string): ReturnType<typeof trackedFilesQueries.listSubmodules> {
    return trackedFilesQueries.listSubmodules(this.db, watchFolderId);
  }

  listProjectComponents(
    watchFolderId: string
  ): ReturnType<typeof trackedFilesQueries.listProjectComponents> {
    return trackedFilesQueries.listProjectComponents(this.db, watchFolderId);
  }
}
