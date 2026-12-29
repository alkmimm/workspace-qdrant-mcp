/**
 * Rules list operation — query rules by scope from Qdrant with mirror fallback.
 */

import type { QdrantClient } from '@qdrant/js-client-rest';
import { describeQdrantError } from '../clients/qdrant-error.js';
import type { SqliteStateManager } from '../clients/sqlite-state-manager.js';
import type { ProjectDetector } from '../utils/project-detector.js';
import type { RuleOptions, RuleResponse, Rule, RuleScope } from './rules-types.js';
import { RULES_COLLECTION, RULES_LIST_FETCH_LIMIT } from './rules-types.js';
import { FIELD_PROJECT_ID, FIELD_CONTENT, FIELD_TITLE } from '../common/native-bridge.js';
import { TENANT_GLOBAL } from '../constants/tenants.js';
import { resolveProjectIdentity } from './branch-scope.js';
import { checkProjectId } from './project-id-check.js';
import { projectEcho, type ProjectEcho } from './project-echo.js';
import { applyByteBudget } from './response-budget.js';
import { truncateChars } from '../utils/truncate.js';

/**
 * Preview length (chars) for summary-mode list entries.
 *
 * Rules are behavioural config an agent loads ONCE at session start, so a
 * partial listing is a correctness problem, not just an ergonomic one — the
 * agent silently operates without the conventions it never saw. 120 chars is
 * enough to recognise a rule and decide whether to fetch its body; the label and
 * title carry the identification. Measured 2026-08-12: at 200 chars a 61-rule
 * set returned 46 entries with `dropped: 4`.
 */
const RULES_LIST_PREVIEW_CHARS = 120;

/** Build Qdrant filter for list query based on scope. */
export function buildListFilter(
  scope: RuleScope,
  projectId?: string,
  includeGlobal = false
): Record<string, unknown> | undefined {
  const mustConditions: Record<string, unknown>[] = [];

  if (scope === TENANT_GLOBAL) {
    mustConditions.push({ key: 'scope', match: { value: TENANT_GLOBAL } });
  } else if (scope === 'project' && projectId) {
    // Global rules apply to every project, so a project-scoped listing that
    // omits them under-reports: a project with no rules of its own answered
    // "0 rules" while global rules existed. Widen to
    // (scope=project AND project_id=X) OR scope=global — `owner` on each rule
    // keeps the two apart. Gated so internal callers that list both scopes
    // separately (agent-rules) do not get globals twice.
    const projectOnly = [
      { key: 'scope', match: { value: 'project' } },
      { key: FIELD_PROJECT_ID, match: { value: projectId } },
    ];
    if (includeGlobal) {
      return {
        should: [{ must: projectOnly }, { key: 'scope', match: { value: TENANT_GLOBAL } }],
      };
    }
    mustConditions.push(...projectOnly);
  }

  return mustConditions.length > 0 ? { must: mustConditions } : undefined;
}

/** Map a Qdrant point payload to a Rule object. */
export function pointToRule(point: {
  id: string | number;
  payload?: Record<string, unknown> | null;
}): Rule {
  const rule: Rule = {
    id: String(point.id),
    content: (point.payload?.[FIELD_CONTENT] as string) ?? '',
    scope: (point.payload?.['scope'] as RuleScope) ?? TENANT_GLOBAL,
  };
  const label = point.payload?.['label'] as string | undefined;
  if (label) rule.label = label;
  const pid = point.payload?.[FIELD_PROJECT_ID] as string | undefined;
  if (pid) rule.projectId = pid;
  // Always surface the owner so a multi-tenant listing is unambiguous:
  // project rules → owning tenant_id; global rules → "global".
  rule.owner = rule.scope === 'project' ? (pid ?? 'unknown-project') : TENANT_GLOBAL;
  const title = point.payload?.[FIELD_TITLE] as string | undefined;
  if (title) rule.title = title;
  const tagsStr = point.payload?.['tags'] as string | undefined;
  if (tagsStr) rule.tags = tagsStr.split(',');
  const priorityRaw = point.payload?.['priority'];
  if (priorityRaw !== undefined && priorityRaw !== null) rule.priority = Number(priorityRaw);
  const createdAt = point.payload?.['created_at'] as string | undefined;
  if (createdAt) rule.createdAt = createdAt;
  const updatedAt = point.payload?.['updated_at'] as string | undefined;
  if (updatedAt) rule.updatedAt = updatedAt;
  return rule;
}

/** Build a scroll request for the rules collection. */
function buildScrollRequest(
  limit: number,
  filter: Record<string, unknown> | undefined,
  cursor?: string
): { limit: number; with_payload: boolean; filter?: Record<string, unknown>; offset?: string } {
  const req: {
    limit: number;
    with_payload: boolean;
    filter?: Record<string, unknown>;
    offset?: string;
  } = {
    limit,
    with_payload: true,
  };
  if (filter) req.filter = filter;
  if (cursor) req.offset = cursor;
  return req;
}

/** Attempt to read rules from the local mirror as fallback. Returns the raw
 *  rules (full content) or null; the caller applies list shaping so the mirror
 *  path is bounded identically to the Qdrant path. */
function readRulesFromMirror(
  stateManager: SqliteStateManager,
  scope: RuleScope,
  resolvedProjectId: string | undefined,
  limit: number,
  includeGlobal = false
): Rule[] | null {
  try {
    const mirrorRows = stateManager.listRulesMirror(scope, resolvedProjectId, limit, includeGlobal);
    if (mirrorRows.length === 0) return null;
    return mirrorRows.map((row) => {
      const scope = (row.scope as RuleScope) ?? TENANT_GLOBAL;
      const rule: Rule = {
        id: row.ruleId,
        content: row.ruleText,
        scope,
        owner: scope === 'project' ? (row.tenantId ?? 'unknown-project') : TENANT_GLOBAL,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
      if (row.tenantId) rule.projectId = row.tenantId;
      return rule;
    });
  } catch {
    return null;
  }
}

/**
 * Cold-start guard: a freshly (re)started MCP container pays connection warmup
 * on its FIRST Qdrant call, which can exceed the MCP client's request timeout
 * (surfacing as -32001) even though a retry — hitting a warm connection —
 * succeeds. Bound the scroll so a slow cold call degrades to the local mirror
 * fast instead of hanging. Warm scrolls of the small rules collection finish in
 * milliseconds, so this deadline is never hit on the normal path.
 */
const RULES_SCROLL_DEADLINE_MS = 2500;

/**
 * Resolve `p`, or `null` if it has not settled within `ms`. A rejection that
 * arrives AFTER the deadline is swallowed so it does not surface as an unhandled
 * rejection; a rejection BEFORE the deadline still rejects the race, so the
 * caller's catch (its existing error→mirror path) handles a genuine failure.
 */
export function withDeadline<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  p.catch(() => undefined);
  return Promise.race([p, deadline]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** Project a full Rule to its summary form (preview + content_length, no body). */
function shapeRuleForList(rule: Rule, summary: boolean): Rule {
  if (!summary) return rule;
  const content = rule.content ?? '';
  const shaped: Rule = {
    id: rule.id,
    scope: rule.scope,
    preview: truncateChars(content, RULES_LIST_PREVIEW_CHARS),
    content_length: content.length,
  };
  if (rule.label) shaped.label = rule.label;
  if (rule.projectId) shaped.projectId = rule.projectId;
  // `owner` stays even though it duplicates `projectId` for project rules:
  // it is the documented discriminator ("always set on list output",
  // rules-types.ts) and both the response message and the tool schema tell
  // agents to read it. ~40 chars/entry is not worth breaking that contract.
  if (rule.owner) shaped.owner = rule.owner;
  if (rule.title) shaped.title = rule.title;
  if (rule.tags) shaped.tags = rule.tags;
  if (rule.priority !== undefined) shaped.priority = rule.priority;
  // Timestamps are dropped from the SUMMARY: two ISO-8601 strings cost ~100
  // chars per entry and no caller ranks or filters rules by them — `priority`
  // does that. They remain available in the full form (`summary: false`) and via
  // `retrieve`. This is the largest single saving in the shape.
  return shaped;
}

/**
 * Shape a raw rules listing like every other read surface (scratchpad/search/
 * grep): optional summary projection + the shared response byte budget + cursor
 * pagination. Shaping is OFF by default (summary=false, budget=0) so internal
 * callers — agent-rules' system-prompt injection, the seeder's content dedup —
 * keep full, untruncated content; the MCP tool surface (buildRuleOptions) turns
 * it on. The caller sets `message`.
 */
function buildListResponse(
  rules: Rule[],
  options: RuleOptions,
  nextPageOffset?: unknown,
  echo: ProjectEcho = {}
): RuleResponse {
  const summary = options.summary ?? false;
  const budget = options.maxResponseBytes ?? 0;
  const shaped = rules.map((r) => shapeRuleForList(r, summary));
  // Shared response budget (same semantics as search/grep/scratchpad): trailing
  // rules are dropped (>=1 kept). Qdrant scroll offsets are inclusive point ids,
  // so resuming at the first dropped rule loses nothing.
  const { kept, dropped } = applyByteBudget(shaped, (r) => JSON.stringify(r).length, budget);
  const response: RuleResponse = {
    success: true,
    action: 'list',
    rules: kept,
    count: kept.length,
    ...echo,
  };
  const firstDropped = shaped[kept.length];
  if (dropped > 0 && firstDropped) {
    response.budget_truncated = { dropped };
    response.next_cursor = firstDropped.id;
  } else if (typeof nextPageOffset === 'string' || typeof nextPageOffset === 'number') {
    response.next_cursor = String(nextPageOffset);
  }
  if (summary) {
    response.hint =
      "Rules are summaries (preview + content_length). For a rule's full text pass " +
      'summary:false, or read one by id with retrieve (collection:"rules", documentId:<id>).';
  }
  return response;
}

/** Best-effort total rule count for the scope (omitted on any failure). */
async function countRules(
  qdrantClient: QdrantClient,
  filter: Record<string, unknown> | undefined
): Promise<number | undefined> {
  try {
    const res = await qdrantClient.count(RULES_COLLECTION, {
      ...(filter ? { filter } : {}),
      exact: true,
    });
    return res.count;
  } catch {
    return undefined;
  }
}

/** List rules by scope from Qdrant, with rules_mirror fallback. */
export async function listRules(
  qdrantClient: QdrantClient,
  stateManager: SqliteStateManager,
  projectDetector: ProjectDetector,
  options: RuleOptions
): Promise<RuleResponse> {
  // ONE default for every caller — MCP surface, prompt injection, seeder dedup,
  // admin REST. See RULES_LIST_FETCH_LIMIT for why splitting this per-surface
  // was wrong (the internal callers are the ones completeness protects).
  const {
    scope = 'project',
    projectId,
    limit = RULES_LIST_FETCH_LIMIT,
    includeGlobal = false,
  } = options;

  let resolvedProjectId = projectId;
  // Read-side project echo (parity with search/grep/list/retrieve/graph): a
  // project-scoped rules listing names the tenant it answered from and how.
  let echo: ProjectEcho = {};
  if (scope === 'project' && !resolvedProjectId) {
    const identity = await resolveProjectIdentity(projectDetector, undefined);
    resolvedProjectId = identity.projectId;
    echo = projectEcho(identity);
  } else if (scope === 'project' && resolvedProjectId) {
    const { problem } = checkProjectId(resolvedProjectId, stateManager);
    if (problem) return { success: false, action: 'list', message: problem };
    echo = projectEcho({ projectId: resolvedProjectId, source: 'projectId' }, resolvedProjectId);
  }

  // When a project-scoped list can't resolve a tenant, buildListFilter yields
  // no filter and the scroll spans every project's rules. Surface that so the
  // agent knows the listing is multi-tenant and reads each rule's `owner`.
  const unresolvedProjectScope = scope === 'project' && !resolvedProjectId;
  // Project listing widened to also carry the globals (see RuleOptions.includeGlobal).
  const widenedToGlobal = scope === 'project' && !!resolvedProjectId && includeGlobal;

  // Shape the mirror fallback identically to the Qdrant path so a degraded
  // response is bounded too (never a raw full-content dump).
  const mirrorResponse = (): RuleResponse | null => {
    const mirrorRules = readRulesFromMirror(
      stateManager,
      scope,
      resolvedProjectId,
      limit,
      includeGlobal
    );
    if (!mirrorRules) return null;
    const response = buildListResponse(mirrorRules, options, undefined, echo);
    response.message = `Found ${response.count} rule(s) from local mirror (Qdrant unavailable)`;
    return response;
  };

  try {
    const filter = buildListFilter(scope, resolvedProjectId, includeGlobal);
    const scrollResult = await withDeadline(
      qdrantClient.scroll(RULES_COLLECTION, buildScrollRequest(limit, filter, options.cursor)),
      RULES_SCROLL_DEADLINE_MS
    );
    if (scrollResult) {
      const rules: Rule[] = scrollResult.points.map(pointToRule);
      const response = buildListResponse(rules, options, scrollResult.next_page_offset, echo);
      response.message = unresolvedProjectScope
        ? `Found ${response.count} rule(s) across ALL projects — the current project could not be detected, so this listing is not scoped. Each rule's "owner" field identifies its project (or "global"). Pass cwd or projectId to scope to one project.`
        : widenedToGlobal
          ? `Found ${response.count} rule(s) for this project plus global rules that apply everywhere — each rule's "owner" field is its project's tenant_id or "global".`
          : `Found ${response.count} rule(s)`;
      const total = await countRules(qdrantClient, filter);
      if (total !== undefined) response.total = total;
      return response;
    }
    // Deadline hit — a slow COLD Qdrant scroll. Serve the local mirror fast so
    // the caller gets its rules instead of an MCP client timeout (-32001).
    const mirror = mirrorResponse();
    if (mirror) return mirror;
    return {
      success: false,
      action: 'list',
      rules: [],
      message:
        'Rules backend (Qdrant) was slow to respond (cold start) and no local mirror was available; retry shortly.',
    };
  } catch (error) {
    const mirror = mirrorResponse();
    if (mirror) return mirror;
    return {
      success: false,
      action: 'list',
      rules: [],
      message: `Failed to list rules: ${describeQdrantError(error)}`,
    };
  }
}
