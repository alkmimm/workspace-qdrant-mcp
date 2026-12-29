/**
 * Shared helpers for rules mutation operations.
 */

import type { QdrantClient } from '@qdrant/js-client-rest';
import type { DaemonClient } from '../clients/daemon-client.js';
import type { SqliteStateManager } from '../clients/sqlite-state-manager.js';
import type { ProjectDetector } from '../utils/project-detector.js';
import { randomUUID } from 'node:crypto';
import { utcNow } from '../utils/timestamps.js';
import {
  PRIORITY_HIGH,
  FIELD_SOURCE_TYPE,
  FIELD_PROJECT_ID,
  FIELD_CONTENT,
  FIELD_TITLE,
} from '../common/native-bridge.js';
import type { RuleAction, RuleResponse, RuleScope } from './rules-types.js';
import { RULES_BASENAME, RULES_COLLECTION } from './rules-types.js';
import { TENANT_GLOBAL } from '../constants/tenants.js';
import { resolveProjectIdentity } from './branch-scope.js';
import { checkProjectId } from './project-id-check.js';

export function isConnectivityError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: string })?.code;
  return (
    code === 'UNAVAILABLE' ||
    code === 'DEADLINE_EXCEEDED' ||
    code === 'ECONNREFUSED' ||
    msg.includes('UNAVAILABLE') ||
    msg.includes('DEADLINE_EXCEEDED') ||
    msg.includes('ECONNREFUSED') ||
    msg.includes('connect ECONNREFUSED')
  );
}

function ruleActionToQueueOp(action: RuleAction): 'add' | 'update' | 'delete' {
  if (action === 'update') return 'update';
  if (action === 'remove') return 'delete';
  return 'add';
}

function buildRulePayload(operation: {
  action: RuleAction;
  label?: string;
  content?: string;
  scope?: RuleScope;
  projectId?: string;
  title?: string;
  tags?: string[];
  priority?: number;
}): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    label: operation.label,
    action: operation.action,
    [FIELD_SOURCE_TYPE]: 'rule',
  };
  if (operation.content) payload[FIELD_CONTENT] = operation.content;
  if (operation.scope) payload['scope'] = operation.scope;
  if (operation.projectId) payload[FIELD_PROJECT_ID] = operation.projectId;
  if (operation.title) payload[FIELD_TITLE] = operation.title;
  if (operation.tags) payload['tags'] = operation.tags;
  if (operation.priority !== undefined) payload['priority'] = operation.priority;
  return payload;
}

export async function queueRuleOperation(
  stateManager: SqliteStateManager,
  operation: {
    action: RuleAction;
    label?: string;
    content?: string;
    scope?: RuleScope;
    projectId?: string;
    title?: string;
    tags?: string[];
    priority?: number;
  }
): Promise<{ queueId: string }> {
  const payload = buildRulePayload(operation);
  const op = ruleActionToQueueOp(operation.action);

  const result = await stateManager.enqueueUnified(
    'text',
    op,
    operation.projectId ?? TENANT_GLOBAL,
    RULES_COLLECTION,
    payload,
    PRIORITY_HIGH,
    'main',
    { source: 'mcp_rules_tool' }
  );

  if (result.status !== 'ok' || !result.data) {
    throw new Error(result.message ?? 'Failed to enqueue operation');
  }
  return { queueId: result.data.queueId };
}

export function upsertMirror(
  stateManager: SqliteStateManager,
  label: string,
  content: string,
  scope: RuleScope | null,
  tenantId: string | null
): void {
  const now = utcNow();
  stateManager.upsertRulesMirror({
    ruleId: label,
    ruleText: content,
    scope,
    tenantId,
    createdAt: now,
    updatedAt: now,
  });
}

export async function resolveProjectScopeId(
  scope: RuleScope,
  projectId: string | undefined,
  projectDetector: ProjectDetector,
  stateManager: SqliteStateManager
): Promise<{ resolvedProjectId: string | undefined; error?: RuleResponse }> {
  // A global rule belongs to no project. With one, `add` would store it where `remove` does
  // not look, and `remove` would delete the project's own rule with the same label.
  if (scope === TENANT_GLOBAL) return { resolvedProjectId: undefined };

  let resolvedProjectId = projectId;
  if (projectId) {
    const { problem } = checkProjectId(projectId, stateManager);
    if (problem) {
      return {
        resolvedProjectId: undefined,
        error: { success: false, action: 'add', message: problem },
      };
    }
  }
  if (!resolvedProjectId) {
    resolvedProjectId = (await resolveProjectIdentity(projectDetector, undefined)).projectId;
  }
  if (!resolvedProjectId) {
    // Caller decides which action label to report — the spread on the
    // returned response can override `action` (see updateRule /
    // removeRule). Default to 'add' for backward compat with addRule.
    return {
      resolvedProjectId: undefined,
      error: {
        success: false,
        action: 'add',
        message:
          'Project-scoped rule requested but the current directory is not a registered project. ' +
          'Run `wqm project watch <path>` first, or pass `projectId` explicitly, or set `scope: "global"`.',
      },
    };
  }
  return { resolvedProjectId };
}

function buildAddMetadata(
  label: string,
  scope: RuleScope,
  resolvedProjectId: string | undefined,
  title: string | undefined,
  tags: string[] | undefined,
  priority: number | undefined
): Record<string, string> {
  const m: Record<string, string> = { scope, rule_type: 'behavioral', label };
  if (resolvedProjectId) m[FIELD_PROJECT_ID] = resolvedProjectId;
  if (title) m[FIELD_TITLE] = title;
  if (tags && tags.length > 0) m['tags'] = tags.join(',');
  if (priority !== undefined) m['priority'] = String(priority);
  return m;
}

function buildAddQueueOp(
  label: string,
  content: string,
  scope: RuleScope,
  resolvedProjectId: string | undefined,
  title: string | undefined,
  tags: string[] | undefined,
  priority: number | undefined
): Parameters<typeof queueRuleOperation>[1] {
  const op: Parameters<typeof queueRuleOperation>[1] = { action: 'add', label, content, scope };
  if (resolvedProjectId) op.projectId = resolvedProjectId;
  if (title) op.title = title;
  if (tags) op.tags = tags;
  if (priority !== undefined) op.priority = priority;
  return op;
}

export async function persistAddRule(
  daemonClient: DaemonClient,
  stateManager: SqliteStateManager,
  label: string,
  content: string,
  scope: RuleScope,
  resolvedProjectId: string | undefined,
  title: string | undefined,
  tags: string[] | undefined,
  priority: number | undefined
): Promise<RuleResponse> {
  const metadata = buildAddMetadata(label, scope, resolvedProjectId, title, tags, priority);
  try {
    const response = await daemonClient.ingestText({
      content,
      collection_basename: RULES_BASENAME,
      tenant_id: resolvedProjectId ?? TENANT_GLOBAL,
      document_id: randomUUID(),
      metadata,
    });
    if (response.success) {
      upsertMirror(stateManager, label, content, scope ?? null, resolvedProjectId ?? null);
      return { success: true, action: 'add', label, message: 'Rule added successfully' };
    }
  } catch (err: unknown) {
    if (!isConnectivityError(err)) throw err;
  }

  const queueResult = await queueRuleOperation(
    stateManager,
    buildAddQueueOp(label, content, scope, resolvedProjectId, title, tags, priority)
  );
  upsertMirror(stateManager, label, content, scope ?? null, resolvedProjectId ?? null);
  return {
    success: true,
    action: 'add',
    label,
    // With Qdrant down, `list` reads the local mirror, where the rule already is.
    message:
      'Rule queued for processing. It is not stored yet: before you update or remove it, wait ' +
      'until action "list" shows it in an answer that does not say "from local mirror".',
    fallback_mode: 'unified_queue',
    queue_id: queueResult.queueId,
  };
}

function buildUpdateMetadata(
  label: string,
  scope: RuleScope,
  resolvedProjectId: string | undefined,
  title: string | undefined,
  tags: string[] | undefined,
  priority: number | undefined
): Record<string, string> {
  const m: Record<string, string> = { label, scope };
  if (resolvedProjectId) m[FIELD_PROJECT_ID] = resolvedProjectId;
  if (title) m[FIELD_TITLE] = title;
  if (tags && tags.length > 0) m['tags'] = tags.join(',');
  if (priority !== undefined) m['priority'] = String(priority);
  return m;
}

function buildUpdateQueueOp(
  label: string,
  content: string,
  scope: RuleScope,
  resolvedProjectId: string | undefined,
  title: string | undefined,
  tags: string[] | undefined,
  priority: number | undefined
): Parameters<typeof queueRuleOperation>[1] {
  const op: Parameters<typeof queueRuleOperation>[1] = {
    action: 'update',
    label,
    content,
    scope,
  };
  if (resolvedProjectId) op.projectId = resolvedProjectId;
  if (title) op.title = title;
  if (tags) op.tags = tags;
  if (priority !== undefined) op.priority = priority;
  return op;
}

/** A stored rule as an update needs it: its identity and what it must carry over. */
export interface StoredRule {
  documentId: string;
  title?: string;
  tags?: string[];
  priority?: number;
}

/** Tags are stored comma-joined (see `buildUpdateMetadata`); accept a list too. */
function storedTags(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  return raw.map((tag) => String(tag).trim()).filter((tag) => tag.length > 0);
}

/** Read the carried-over fields of a rule payload; absent ones stay absent. */
function storedRuleFields(payload: Record<string, unknown>): Omit<StoredRule, 'documentId'> {
  const title = payload[FIELD_TITLE];
  const tags = storedTags(payload['tags']);
  const priority = Number(payload['priority'] ?? NaN);
  return {
    ...(typeof title === 'string' && title ? { title } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    ...(Number.isFinite(priority) ? { priority } : {}),
  };
}

/** The point holding the rule with this label+scope+tenant, or null. Throws on Qdrant errors. */
export async function findRulePointByLabel(
  qdrantClient: QdrantClient,
  label: string,
  scope: RuleScope,
  resolvedProjectId: string | undefined
): Promise<{ id: string | number; payload?: Record<string, unknown> | null } | null> {
  const must: Record<string, unknown>[] = [
    { key: 'label', match: { value: label } },
    { key: 'scope', match: { value: scope } },
  ];
  if (scope === 'project' && resolvedProjectId) {
    must.push({ key: FIELD_PROJECT_ID, match: { value: resolvedProjectId } });
  }
  const result = await qdrantClient.scroll(RULES_COLLECTION, {
    filter: { must },
    limit: 1,
    with_payload: true,
  });
  return result.points?.[0] ?? null;
}

/**
 * Resolve a stored rule from its label+scope+tenant.
 *
 * For updates the caller has a label, not the document_id — but the daemon
 * DERIVES the Qdrant point id from `(tenant, branch, document_id, chunk)`, so an
 * update must re-supply the ORIGINAL `document_id` to land on the same point.
 * The Qdrant point id is NOT the document_id (it is the derived hash), so we
 * must read it back from the payload. Returning the point id here would make the
 * daemon derive a fresh point id and create a DUPLICATE instead of updating.
 *
 * Returns:
 *  - the rule, with its stored `document_id` as string, when one matches.
 *  - null when no rule with that (label, scope, project_id) tuple exists.
 *  - throws on Qdrant errors (caller decides whether to fall back to queue).
 */
export async function findRuleByLabel(
  qdrantClient: QdrantClient,
  label: string,
  scope: RuleScope,
  resolvedProjectId: string | undefined
): Promise<StoredRule | null> {
  const first = await findRulePointByLabel(qdrantClient, label, scope, resolvedProjectId);
  if (!first) return null;
  const payload: Record<string, unknown> = first.payload ?? {};
  const docId = payload['document_id'];
  // Fall back to the point id only if a legacy point lacks a stored document_id.
  const documentId =
    typeof docId === 'string' || typeof docId === 'number' ? String(docId) : String(first.id);
  return { documentId, ...storedRuleFields(payload) };
}

/** The stored `document_id` alone — see {@link findRuleByLabel}. */
export async function findRuleIdByLabel(
  qdrantClient: QdrantClient,
  label: string,
  scope: RuleScope,
  resolvedProjectId: string | undefined
): Promise<string | null> {
  return (await findRuleByLabel(qdrantClient, label, scope, resolvedProjectId))?.documentId ?? null;
}

/** Page size for the exact-duplicate idempotency scroll. */
const EXACT_DUP_SCROLL_PAGE = 256;
/** Hard cap on pages walked (256 * 256 = 65 536 rules) so a pathological
 *  non-terminating cursor can never hang the add path. Past this we treat the
 *  bucket as "no exact duplicate found" and let the add proceed. */
const EXACT_DUP_SCROLL_MAX_PAGES = 256;

/**
 * Find an existing rule whose trimmed content equals `target`, within the
 * pre-built (scope, tenant) `filter`. Drives idempotent `add`.
 *
 * Paginates the scroll instead of inspecting a single 256-row page: a
 * (scope, tenant) bucket can exceed one page, and the WHOLE point of this
 * check is that re-adding identical content is a no-op — a single-page cap
 * would silently miss a duplicate past the first page and create exactly the
 * row the check exists to prevent.
 *
 * Fail-open: any Qdrant error returns null so the add proceeds rather than
 * being blocked by a transient read failure.
 */
export async function findExactContentRuleId(
  qdrantClient: QdrantClient,
  filter: Record<string, unknown> | null,
  target: string
): Promise<{ id: string; label?: string } | null> {
  const trimmed = target.trim();
  if (!trimmed) return null;
  try {
    let offset: string | number | undefined;
    for (let page = 0; page < EXACT_DUP_SCROLL_MAX_PAGES; page++) {
      const result = await qdrantClient.scroll(RULES_COLLECTION, {
        limit: EXACT_DUP_SCROLL_PAGE,
        with_payload: true,
        ...(filter ? { filter } : {}),
        ...(offset !== undefined ? { offset } : {}),
      });
      for (const point of result.points ?? []) {
        const existing = (point.payload?.[FIELD_CONTENT] as string | undefined)?.trim();
        if (existing === trimmed) {
          const label = point.payload?.['label'] as string | undefined;
          return { id: String(point.id), ...(label ? { label } : {}) };
        }
      }
      const next = result.next_page_offset;
      if (typeof next === 'string' || typeof next === 'number') {
        offset = next;
      } else {
        // null / undefined / object cursor → Qdrant has no further pages.
        return null;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export async function persistUpdateRule(
  daemonClient: DaemonClient,
  qdrantClient: QdrantClient,
  stateManager: SqliteStateManager,
  label: string,
  content: string,
  scope: RuleScope,
  resolvedProjectId: string | undefined,
  title: string | undefined,
  tags: string[] | undefined,
  priority: number | undefined
): Promise<RuleResponse> {
  // F-015: pass the resolved project tenant (or TENANT_GLOBAL for
  // global rules) so the daemon's (label, tenant_id) match targets
  // the correct rule.
  const tenantId = resolvedProjectId ?? TENANT_GLOBAL;
  // The write replaces the whole point, so a field the caller left out must be
  // restated from the stored rule or it is erased by an update of the text.
  let kept: Omit<StoredRule, 'documentId'> | undefined;
  try {
    const existing = await findRuleByLabel(qdrantClient, label, scope, resolvedProjectId);
    if (existing === null) {
      return {
        success: false,
        action: 'update',
        label,
        message: `No rule with label "${label}" in scope "${scope}" — use action "add" to create it.`,
      };
    }
    kept = existing;
    const response = await daemonClient.ingestText({
      content,
      collection_basename: RULES_BASENAME,
      tenant_id: tenantId,
      document_id: existing.documentId,
      metadata: buildUpdateMetadata(
        label,
        scope,
        resolvedProjectId,
        title ?? kept.title,
        tags ?? kept.tags,
        priority ?? kept.priority
      ),
    });
    if (response.success) {
      upsertMirror(stateManager, label, content, scope, resolvedProjectId ?? null);
      return { success: true, action: 'update', label, message: 'Rule updated successfully' };
    }
  } catch (err: unknown) {
    if (!isConnectivityError(err)) throw err;
  }

  const lossy = !kept && (title === undefined || tags === undefined || priority === undefined);
  const queueResult = await queueRuleOperation(
    stateManager,
    buildUpdateQueueOp(
      label,
      content,
      scope,
      resolvedProjectId,
      title ?? kept?.title,
      tags ?? kept?.tags,
      priority ?? kept?.priority
    )
  );
  upsertMirror(stateManager, label, content, scope, resolvedProjectId ?? null);
  return {
    success: true,
    action: 'update',
    label,
    message: lossy
      ? 'Rule update queued for processing. The stored rule could not be read, so any title, ' +
        'tags or priority you did not pass will be cleared — pass them again to keep them.'
      : 'Rule update queued for processing',
    fallback_mode: 'unified_queue',
    queue_id: queueResult.queueId,
  };
}
