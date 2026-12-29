/**
 * Rules tool facade — delegates to domain-specific modules.
 *
 * - rules-types.ts: Types, interfaces, constants
 * - rules-add-checks.ts: What `add` checks against the stored rules
 * - rules-mutations.ts: Add, update, remove operations
 * - rules-list.ts: List/query operations with mirror fallback
 */

import type { QdrantClient } from '@qdrant/js-client-rest';
import { getQdrantClient } from '../clients/qdrant-client-factory.js';
import type { DaemonClient } from '../clients/daemon-client.js';
import type { SqliteStateManager } from '../clients/sqlite-state-manager.js';
import type { ProjectDetector } from '../utils/project-detector.js';

// Re-export all types
export type {
  RuleAction,
  RuleScope,
  Rule,
  RuleOptions,
  RuleResponse,
  RuleToolConfig,
} from './rules-types.js';

import type { RuleOptions, RuleResponse, RuleToolConfig, RuleScope } from './rules-types.js';
import { FIELD_PROJECT_ID } from '../common/native-bridge.js';
import { checkNewRule } from './rules-add-checks.js';
import { addRule, updateRule, removeRule } from './rules-mutations.js';
import { listRules } from './rules-list.js';
import { findExactContentRuleId, resolveProjectScopeId } from './rules-mutation-helpers.js';

/**
 * Rules tool for behavioral rules management
 */
export class RulesTool {
  private readonly qdrantClient: QdrantClient;
  private readonly daemonClient: DaemonClient;
  private readonly stateManager: SqliteStateManager;
  private readonly projectDetector: ProjectDetector;

  constructor(
    config: RuleToolConfig,
    daemonClient: DaemonClient,
    stateManager: SqliteStateManager,
    projectDetector: ProjectDetector
  ) {
    this.qdrantClient = getQdrantClient({
      url: config.qdrantUrl,
      apiKey: config.qdrantApiKey,
      timeout: config.qdrantTimeout,
    });
    this.daemonClient = daemonClient;
    this.stateManager = stateManager;
    this.projectDetector = projectDetector;
  }

  async execute(options: RuleOptions): Promise<RuleResponse> {
    switch (options.action) {
      case 'add':
        return this.add(options);
      case 'update':
        return updateRule(
          this.daemonClient,
          this.qdrantClient,
          this.stateManager,
          this.projectDetector,
          options
        );
      case 'remove':
        return removeRule(this.stateManager, this.projectDetector, options);
      case 'list':
        return listRules(this.qdrantClient, this.stateManager, this.projectDetector, options);
      default:
        return {
          success: false,
          action: options.action,
          message: `Unknown action: ${String(options.action)}`,
        };
    }
  }

  /** Save a new rule, once it was checked against the stored ones. */
  private async add(options: RuleOptions): Promise<RuleResponse> {
    let notice: Pick<RuleResponse, 'closest_rules' | 'hint'> = {};
    if (options.content?.trim()) {
      const scope: RuleScope = options.scope ?? 'project';
      const { resolvedProjectId, error: scopeError } = await resolveProjectScopeId(
        scope,
        options.projectId,
        this.projectDetector,
        this.stateManager
      );

      // Tenant hardening: without a project tenant there are no "own" rules to
      // check against, and falling back to every project's would leak them.
      if (scopeError) return scopeError;

      // Idempotent-by-content: an EXACT duplicate (same trimmed content in
      // the same scope/tenant, regardless of label) is a no-op, not a new
      // row. Deterministic and daemon-independent.
      const exact = await this.findExactContentRule(options.content, scope, resolvedProjectId);
      if (exact) {
        const resolvedLabel = exact.label ?? options.label;
        return {
          success: true,
          action: 'add',
          ...(resolvedLabel ? { label: resolvedLabel } : {}),
          message: exact.label
            ? `Identical rule already exists (label "${exact.label}"); add is a no-op (idempotent by content).`
            : 'Identical rule already exists; add is a no-op (idempotent by content).',
        };
      }

      const label = options.label?.trim();
      // Without a label, `addRule` refuses below and there is nothing to compare for.
      if (label) {
        // Before the save: afterwards the new rule would be its own closest match.
        const checked = await checkNewRule(this.daemonClient, this.qdrantClient, {
          label,
          content: options.content,
          scope,
          projectId: resolvedProjectId,
        });
        if ('refusal' in checked) return checked.refusal;
        notice = checked.notice;
      }
    }
    const added = await addRule(
      this.daemonClient,
      this.stateManager,
      this.projectDetector,
      options
    );
    return { ...added, ...notice };
  }

  /**
   * Find an existing rule whose content is byte-identical (after trimming) to
   * `content`, within the same scope/tenant. Drives idempotent `add`: re-adding
   * the same rule — even under a different label — is a no-op instead of a new
   * duplicate row.
   *
   * Deterministic (exact string compare, no embedding) and fail-open: any
   * Qdrant error returns null so the add proceeds rather than being blocked.
   */
  private async findExactContentRule(
    content: string,
    scope: RuleScope,
    projectId: string | undefined
  ): Promise<{ id: string; label?: string } | null> {
    // Paginated, fail-open scroll lives in rules-mutation-helpers so the
    // >256-rows-per-bucket regression is covered by a unit test with a
    // multi-page scroll mock (the class wiring is awkward to build in a test).
    return findExactContentRuleId(
      this.qdrantClient,
      buildExactScopeFilter(scope, projectId),
      content
    );
  }
}

/** Build a Qdrant filter restricting the EXACT-content idempotency check to a
 *  single (scope, tenant) bucket. Unlike the comparison by meaning, global
 *  rules are NOT folded into a project-scope check: idempotency must be
 *  exact — a project rule and a global rule with the same text are distinct
 *  rows in distinct scopes. Returns null when a project scope has no tenant
 *  (caller already refuses that path), leaving the check a safe no-op. */
function buildExactScopeFilter(
  scope: RuleScope,
  projectId: string | undefined
): Record<string, unknown> | null {
  if (scope === 'project') {
    if (!projectId) return null;
    return {
      must: [
        { key: 'scope', match: { value: 'project' } },
        { key: FIELD_PROJECT_ID, match: { value: projectId } },
      ],
    };
  }
  return { must: [{ key: 'scope', match: { value: 'global' } }] };
}
