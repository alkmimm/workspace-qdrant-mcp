/**
 * What `rules add` checks before saving, against a server that answers as Qdrant does.
 *
 * The comparison with the stored rules had never found anything: the collection holds
 * only named vectors, Qdrant answers 400 to a query that does not say which one it
 * means, and the error was swallowed. A stub of the client accepts any request, so it
 * could not show that; here the real client talks to a local server.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DaemonClient } from '../../src/clients/daemon-client.js';
import type { SqliteStateManager } from '../../src/clients/sqlite-state-manager.js';
import { RulesTool, type RuleOptions, type RuleResponse } from '../../src/tools/rules.js';
import { logWarn } from '../../src/utils/logger.js';
import type { ProjectDetector } from '../../src/utils/project-detector.js';

vi.mock('../../src/utils/logger.js', async (original) => ({
  ...(await original<typeof import('../../src/utils/logger.js')>()),
  logWarn: vi.fn(),
}));

interface Condition {
  key?: string;
  match?: { value: unknown };
  must?: Condition[];
  should?: Condition[];
}
interface QdrantRequest {
  query: number[];
  using?: string;
  limit: number;
  with_payload?: boolean;
  filter?: Condition;
}
interface StoredRule {
  id: string;
  vector: number[];
  payload: Record<string, unknown>;
}

/** The part of Qdrant's filter language the rules tool uses. */
function matches(payload: Record<string, unknown>, condition: Condition | undefined): boolean {
  if (!condition) return true;
  if (condition.key) return payload[condition.key] === condition.match?.value;
  return (
    (condition.must ?? []).every((one) => matches(payload, one)) &&
    (!condition.should || condition.should.some((one) => matches(payload, one)))
  );
}

let stored: StoredRule[];
/** Set to make Qdrant refuse one operation. */
let refusal: { operation: string; error: string } | null;

function answer(operation: string, body: QdrantRequest): { error: string } | { points: object[] } {
  if (refusal?.operation === operation) return { error: refusal.error };
  const inScope = stored.filter((rule) => matches(rule.payload, body.filter));
  if (operation === 'scroll') {
    return { points: inScope.map(({ id, payload }) => ({ id, payload })).slice(0, body.limit) };
  }
  // Word for word what Qdrant 1.20.2 says to a query without `using`.
  if (body.using !== 'dense') return { error: 'Wrong input: Not existing vector name error: ' };
  const points = inScope
    .map(({ id, payload, vector }) => ({
      id,
      ...(body.with_payload ? { payload } : {}),
      score: vector.reduce((sum, value, axis) => sum + value * body.query[axis]!, 0),
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, body.limit);
  return { points };
}

const server = http.createServer((request, response) => {
  let raw = '';
  request.on('data', (chunk) => (raw += chunk));
  request.on('end', () => {
    const operation = (request.url ?? '').split('?')[0]!.split('/').pop()!;
    const reply = raw ? answer(operation, JSON.parse(raw) as QdrantRequest) : { points: [] };
    const failed = 'error' in reply;
    response.writeHead(failed ? 400 : 200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(failed ? { status: reply } : { result: reply, status: 'ok' }));
  });
});
let qdrantUrl: string;

beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  qdrantUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
});

/** A stored rule whose text is this close to the one being added. */
function rule(label: string, similarity: number, owner = 'global'): StoredRule {
  return {
    id: `id-${label}-${owner}`,
    vector: [similarity, Math.sqrt(1 - similarity ** 2)],
    payload: {
      label,
      content: `Whole text of ${label}. `.repeat(20),
      scope: owner === 'global' ? 'global' : 'project',
      ...(owner === 'global' ? {} : { project_id: owner }),
    },
  };
}

const embedText = vi.fn();
const ingestText = vi.fn();
const enqueueUnified = vi.fn();
/** The rows of the local mirror, which `list` reads when Qdrant gives no answer. */
let mirror: object[];

beforeEach(() => {
  stored = [];
  mirror = [];
  refusal = null;
  vi.mocked(logWarn).mockClear();
  embedText.mockReset().mockResolvedValue({ success: true, embedding: [1, 0] });
  // As in the daemon, a saved rule is found from then on.
  ingestText.mockReset().mockImplementation(async () => {
    stored.push(rule('new-rule', 1));
    return { success: true };
  });
  enqueueUnified.mockReset().mockResolvedValue({ status: 'ok', data: { queueId: 'q-1' } });
});
afterEach(() => {
  vi.useRealTimers();
});

function run(options: RuleOptions): Promise<RuleResponse> {
  const tool = new RulesTool(
    { qdrantUrl },
    { embedText, ingestText } as unknown as DaemonClient,
    {
      upsertRulesMirror: (row: object) => mirror.push(row),
      listRulesMirror: () => mirror,
      enqueueUnified,
    } as unknown as SqliteStateManager,
    {} as ProjectDetector
  );
  return tool.execute(options);
}
function add(options: Partial<RuleOptions> = {}): Promise<RuleResponse> {
  return run({
    action: 'add',
    label: 'new-rule',
    content: 'Use uv for Python packages',
    scope: 'global',
    ...options,
  });
}
const labels = (response: RuleResponse) => response.closest_rules?.map(({ label }) => label);

describe('rules add: the stored rules nearest in meaning', () => {
  it('come with the saved rule: three at most, nearest first, with their whole text', async () => {
    stored = [
      rule('use-pytest', 0.2),
      rule('prefer-uv', 0.9),
      rule('pin-python', 0.5),
      rule('no-pip', 0.7),
    ];
    const response = await add();
    expect(response).toMatchObject({ success: true, message: 'Rule added successfully' });
    expect(ingestText).toHaveBeenCalledTimes(1);
    expect(labels(response)).toEqual(['prefer-uv', 'no-pip', 'pin-python']);
    expect(response.closest_rules![0]!.content).toBe('Whole text of prefer-uv. '.repeat(20));
    expect(response.hint).toContain('one of them repeats "new-rule"');
    expect(response.hint).toContain('contradicts "new-rule", ask the user');
  });

  it('are those the new rule will be loaded with, never another project’s', async () => {
    stored = [rule('own', 0.5, 'project-a'), rule('other', 0.9, 'project-b'), rule('shared', 0.3)];
    expect(labels(await add({ scope: 'project', projectId: 'project-a' }))).toEqual([
      'own',
      'shared',
    ]);
    stored.pop(); // the rule just added
    expect(labels(await add())).toEqual(['shared']);
  });

  it('are an empty list when there is none to compare with', async () => {
    const response = await add();
    expect(response).toMatchObject({ success: true, closest_rules: [] });
    expect(response.hint).toBeUndefined();
  });

  it('come with a rule that had to be queued too', async () => {
    stored = [rule('prefer-uv', 0.9)];
    ingestText.mockRejectedValue(new Error('14 UNAVAILABLE: connect ECONNREFUSED'));
    const response = await add();
    expect(response).toMatchObject({ success: true, queue_id: 'q-1' });
    expect(response.message).toContain('not stored yet');
    expect(labels(response)).toEqual(['prefer-uv']);

    // The rule is in the mirror from the start, so the answer has to tell the two lists apart.
    refusal = { operation: 'scroll', error: 'Service internal error' };
    const list = await run({ action: 'list', scope: 'global' });
    expect(list.rules).toEqual([expect.objectContaining({ id: 'new-rule' })]);
    expect(list.message).toContain('from local mirror');
    expect(response.message).toContain('an answer that does not say "from local mirror"');
  });

  it('do not hide a save that failed: with the daemon down the call ends in an error', async () => {
    const down = '14 UNAVAILABLE: connect ECONNREFUSED';
    embedText.mockRejectedValue(new Error(down));
    ingestText.mockRejectedValue(new Error(down));
    enqueueUnified.mockResolvedValue({ status: 'degraded', data: null, message: down });
    await expect(add()).rejects.toThrow(down);
  });

  it.each([
    [
      'the embedding call fails',
      '14 UNAVAILABLE: connect ECONNREFUSED',
      () => embedText.mockRejectedValue(new Error('14 UNAVAILABLE: connect ECONNREFUSED')),
    ],
    [
      'the daemon has no embedding',
      'model not loaded',
      () =>
        embedText.mockResolvedValue({
          success: false,
          embedding: [],
          error_message: 'model not loaded',
        }),
    ],
    [
      'Qdrant refuses the query',
      'Vector dimension error: expected dim: 768, got 2',
      () => {
        refusal = {
          operation: 'query',
          error: 'Vector dimension error: expected dim: 768, got 2',
        };
      },
    ],
    [
      'the answer takes too long',
      'no answer in 5 s',
      () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        embedText.mockImplementation(() => {
          setImmediate(() => vi.advanceTimersByTime(5000));
          return new Promise(() => {});
        });
      },
    ],
  ])(
    'are not claimed when %s: the rule is saved and the answer says why',
    async (_, cause, fail) => {
      stored = [rule('prefer-uv', 0.9)];
      fail();
      const response = await add();
      expect(response).toMatchObject({ success: true, message: 'Rule added successfully' });
      expect(ingestText).toHaveBeenCalledTimes(1);
      expect(response).not.toHaveProperty('closest_rules');
      expect(response.hint).toContain(
        `"new-rule" was not checked against the stored rules (${cause})`
      );
      expect(vi.mocked(logWarn).mock.calls).toEqual([
        [expect.any(String), { label: 'new-rule', cause }],
      ]);
    }
  );
});

describe('rules add: a global rule', () => {
  it('belongs to no project, even when the caller names one', async () => {
    expect(await add({ projectId: 'project-a' })).toMatchObject({ success: true });
    const saved = ingestText.mock.calls[0]![0];
    expect(saved.tenant_id).toBe('global');
    expect(saved.metadata).not.toHaveProperty('project_id');
  });
});

describe('rules add: a label already in use', () => {
  it('is refused in the same scope, showing the rule that has it', async () => {
    stored = [rule('new-rule', 0.4, 'project-a')];
    const response = await add({ scope: 'project', projectId: 'project-a' });
    expect(response).toMatchObject({ success: false, label: 'new-rule' });
    expect(response.message).toContain('already has a rule labelled "new-rule"');
    // Its removal may still be in the queue: an update now would be deleted by it.
    expect(response.message).toContain('its removal may still be running: add again in a minute');
    // It may also have matched nothing, and then waiting has no end.
    expect(response.message).toContain('did not reach the rule: tell the user');
    expect(response.closest_rules).toEqual([
      expect.objectContaining({
        label: 'new-rule',
        content: 'Whole text of new-rule. '.repeat(20),
      }),
    ]);
    expect(embedText).not.toHaveBeenCalled();
    expect(ingestText).not.toHaveBeenCalled();
  });

  it('is free in any other scope', async () => {
    stored = [rule('new-rule', 0.4), rule('new-rule', 0.4, 'project-b')];
    const response = await add({ scope: 'project', projectId: 'project-a' });
    expect(response.success).toBe(true);
    expect(ingestText).toHaveBeenCalledTimes(1);
  });

  it('does not hold up the add when Qdrant cannot tell, and the answer says so', async () => {
    refusal = { operation: 'scroll', error: 'Service internal error' };
    const response = await add();
    expect(response.success).toBe(true);
    expect(response.hint).toContain(
      'was not checked against the stored rules (Service internal error)'
    );
    expect(response.hint).toContain('have the same label');
  });

  it('is asked for before anything is compared', async () => {
    const response = await add({ label: '  ' });
    expect(response).toMatchObject({ success: false });
    expect(response.message).toContain('Label is required');
    expect(embedText).not.toHaveBeenCalled();
  });
});
