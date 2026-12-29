/**
 * What `rules add` checks against the stored rules before it saves a new one.
 *
 * The check may not cost the caller the rule: when it cannot run, the add goes on,
 * and the answer says that the rule was not checked.
 */

import type { QdrantClient } from '@qdrant/js-client-rest';

import type { DaemonClient } from '../clients/daemon-client.js';
import { queryPoints } from '../clients/qdrant-query.js';
import { logWarn } from '../utils/logger.js';
import { buildListFilter, pointToRule, withDeadline } from './rules-list.js';
import { findRulePointByLabel } from './rules-mutation-helpers.js';
import { RULES_COLLECTION, type Rule, type RuleResponse, type RuleScope } from './rules-types.js';
import { DENSE_VECTOR_NAME } from './search-types.js';

/** Stored rules shown with every add. */
const CLOSEST_RULES = 3;

/** The longest the check may hold up the save. */
const CHECK_DEADLINE_MS = 5000;

export interface NewRule {
  label: string;
  content: string;
  scope: RuleScope;
  projectId: string | undefined;
}

/** Either the answer that refuses the add, or what to add to its answer once saved. */
export type CheckedRule =
  | { refusal: RuleResponse }
  | { notice: Pick<RuleResponse, 'closest_rules' | 'hint'> };

export async function checkNewRule(
  daemonClient: DaemonClient,
  qdrantClient: QdrantClient,
  rule: NewRule
): Promise<CheckedRule> {
  try {
    const checked = await withDeadline(
      compareWithStoredRules(daemonClient, qdrantClient, rule),
      CHECK_DEADLINE_MS
    );
    if (!checked) throw new Error(`no answer in ${CHECK_DEADLINE_MS / 1000} s`);
    return checked;
  } catch (error) {
    const cause = describe(error);
    logWarn('rules add: not checked against the stored rules', { label: rule.label, cause });
    const hint =
      `"${rule.label}" was not checked against the stored rules (${cause}): one of them may ` +
      'repeat it, contradict it or have the same label (remove deletes every rule with that ' +
      'label in the scope). Use action "list" to look.';
    return { notice: { hint } };
  }
}

/** Throws when it cannot tell. */
async function compareWithStoredRules(
  daemonClient: DaemonClient,
  qdrantClient: QdrantClient,
  rule: NewRule
): Promise<CheckedRule> {
  const { label, scope, projectId } = rule;
  // A second rule with this label could not be told from the first: `update` would
  // change one of the two or replace both, and `remove` would delete both.
  const taken = await findRulePointByLabel(qdrantClient, label, scope, projectId);
  if (taken) {
    return {
      refusal: {
        success: false,
        action: 'add',
        label,
        closest_rules: [pointToRule(taken)],
        message:
          `Not added: scope "${scope}" already has a rule labelled "${label}", shown in closest_rules. ` +
          'To change it, use action "update" with the complete new text, which replaces the stored one. ' +
          'For a different rule, choose another label. If you have just removed that rule, its ' +
          'removal may still be running: add again in a minute. If it is refused then too, the ' +
          'removal did not reach the rule: tell the user.',
      },
    };
  }

  const closest = await findClosestRules(daemonClient, qdrantClient, rule);
  if (closest.length === 0) return { notice: { closest_rules: [] } };
  // The caller judges them: their order proved reliable, but no score told a repeat
  // from a rule that says the opposite (docs/specs/02-collection-architecture.md,
  // "Similar Rules on Add").
  const hint =
    'closest_rules are the stored rules nearest in meaning, nearest first. They come with every ' +
    'add and usually need no action. Every session loads them all, so keep a single rule when ' +
    `one of them repeats "${label}": remove "${label}" if the other one already covers it; ` +
    'otherwise update the other one with the complete merged text (update replaces the text and ' +
    `keeps the title, tags and priority that you leave out), then remove "${label}". If one ` +
    `contradicts "${label}", ask the user which of the two stays. Pass each rule's own scope. ` +
    'A global rule applies to every project: ask the user before changing it.';
  return { notice: { closest_rules: closest, hint } };
}

/** The nearest rules among those the new one will be loaded with. */
async function findClosestRules(
  daemonClient: DaemonClient,
  qdrantClient: QdrantClient,
  { content, scope, projectId }: NewRule
): Promise<Rule[]> {
  const { embedding, error_message } = await daemonClient.embedText({ text: content });
  if (!embedding?.length) throw new Error(error_message || 'the daemon returned no embedding');
  const filter = buildListFilter(scope, projectId, true);
  // Without a filter, the query would reach the rules of every project.
  if (!filter) throw new Error('the project is unknown');
  const points = await queryPoints(qdrantClient, RULES_COLLECTION, {
    vector: { name: DENSE_VECTOR_NAME, vector: embedding },
    limit: CLOSEST_RULES,
    with_payload: true,
    filter,
  });
  return points.map(pointToRule);
}

/** Qdrant's own sentence when there is one: the client's message is only the HTTP status text. */
function describe(error: unknown): string {
  const answer = (error as { data?: { status?: { error?: string } } } | undefined)?.data;
  return answer?.status?.error ?? (error instanceof Error ? error.message : String(error));
}
