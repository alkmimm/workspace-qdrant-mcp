/**
 * Regression tests for findRuleIdByLabel.
 *
 * The daemon derives the Qdrant point id from (tenant, branch, document_id,
 * chunk), so an UPDATE must re-supply the stored `document_id` — NOT the point
 * id — to land on the same point. Returning the point id made the daemon derive
 * a fresh id and create a DUPLICATE rule instead of updating in place.
 */

import { describe, it, expect, vi } from 'vitest';
import type { QdrantClient } from '@qdrant/js-client-rest';
import type { DaemonClient } from '../../src/clients/daemon-client.js';
import type { SqliteStateManager } from '../../src/clients/sqlite-state-manager.js';
import {
  findRuleByLabel,
  findRuleIdByLabel,
  persistUpdateRule,
} from '../../src/tools/rules-mutation-helpers.js';

function qdrantWith(scrollImpl: (coll: string, req: unknown) => Promise<unknown>): QdrantClient {
  return { scroll: vi.fn(scrollImpl) } as unknown as QdrantClient;
}

describe('findRuleIdByLabel', () => {
  it('returns the stored document_id, not the (derived) Qdrant point id', async () => {
    const q = qdrantWith(async () => ({
      points: [{ id: 'derived-point-id-XXXX', payload: { document_id: 'original-doc-id-1234' } }],
    }));

    const id = await findRuleIdByLabel(q, 'grep-for-exact', 'global', undefined);

    expect(id).toBe('original-doc-id-1234');
    expect(id).not.toBe('derived-point-id-XXXX');
  });

  it('requests the payload (with_payload:true) so document_id is available', async () => {
    const scroll = vi.fn(async () => ({
      points: [{ id: 'p', payload: { document_id: 'd' } }],
    }));
    const q = { scroll } as unknown as QdrantClient;

    await findRuleIdByLabel(q, 'search-first', 'global', undefined);

    expect(scroll).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ with_payload: true })
    );
  });

  it('falls back to the point id when a legacy point has no stored document_id', async () => {
    const q = qdrantWith(async () => ({ points: [{ id: 'legacy-point-id', payload: {} }] }));

    const id = await findRuleIdByLabel(q, 'old-rule', 'global', undefined);

    expect(id).toBe('legacy-point-id');
  });

  it('returns null when no rule matches the label/scope', async () => {
    const q = qdrantWith(async () => ({ points: [] }));

    const id = await findRuleIdByLabel(q, 'missing', 'global', undefined);

    expect(id).toBeNull();
  });

  it('scopes project rules by project_id in the filter', async () => {
    const scroll = vi.fn(async () => ({ points: [{ id: 'p', payload: { document_id: 'd' } }] }));
    const q = { scroll } as unknown as QdrantClient;

    await findRuleIdByLabel(q, 'proj-rule', 'project', 'tenant-xyz');

    const req = scroll.mock.calls[0][1] as {
      filter: { must: Array<{ match: { value: unknown } }> };
    };
    const values = req.filter.must.map((c) => c.match.value);
    expect(values).toContain('tenant-xyz');
  });
});

describe('an update carries over what it was not given', () => {
  // The write replaces the whole point: before this, updating a rule's text
  // erased its title, tags and priority.
  const payload = { document_id: 'doc-1', title: 'Use uv', tags: 'python, tooling', priority: '7' };
  const qdrant = () => qdrantWith(async () => ({ points: [{ id: 'p', payload }] }));
  const state = () =>
    ({
      upsertRulesMirror: vi.fn(),
      enqueueUnified: vi.fn().mockResolvedValue({ status: 'ok', data: { queueId: 'q-1' } }),
    }) as unknown as SqliteStateManager;
  type Kept = [title?: string, tags?: string[], priority?: number];
  const update = (daemon: DaemonClient, sm: SqliteStateManager, ...[title, tags, priority]: Kept) =>
    persistUpdateRule(
      daemon,
      qdrant(),
      sm,
      'use-uv',
      'new text',
      'global',
      undefined,
      title,
      tags,
      priority
    );

  it('reads the stored fields, whatever shape they were stored in', async () => {
    expect(await findRuleByLabel(qdrant(), 'use-uv', 'global', undefined)).toEqual({
      documentId: 'doc-1',
      title: 'Use uv',
      tags: ['python', 'tooling'],
      priority: 7,
    });
    const listed = qdrantWith(async () => ({
      points: [{ id: 'p', payload: { tags: ['a'], priority: 0 } }],
    }));
    expect(await findRuleByLabel(listed, 'x', 'global', undefined)).toEqual({
      documentId: 'p',
      tags: ['a'],
      priority: 0,
    });
  });

  it('restates them on the direct write, letting given values win', async () => {
    const ingestText = vi.fn().mockResolvedValue({ success: true });
    const daemon = { ingestText } as unknown as DaemonClient;

    await update(daemon, state());
    await update(daemon, state(), 'Other', ['x'], 1);

    expect(ingestText.mock.calls[0]?.[0].metadata).toMatchObject({
      title: 'Use uv',
      tags: 'python,tooling',
      priority: '7',
    });
    expect(ingestText.mock.calls[1]?.[0].metadata).toMatchObject({
      title: 'Other',
      tags: 'x',
      priority: '1',
    });
  });

  it('says so when the stored rule could not be read', async () => {
    const down = Object.assign(new Error('connect ECONNREFUSED'), { code: 'UNAVAILABLE' });
    const unreachable = qdrantWith(async () => Promise.reject(down));
    const run = (...[title, tags, priority]: Kept) =>
      persistUpdateRule(
        {} as DaemonClient,
        unreachable,
        state(),
        'use-uv',
        'new text',
        'global',
        undefined,
        title,
        tags,
        priority
      );

    expect((await run()).message).toMatch(
      /title, tags or priority you did not pass will be cleared/
    );
    expect((await run('T', [], 1)).message).toBe('Rule update queued for processing');
  });

  it('restates them when the daemon is down and the update is queued', async () => {
    const down = Object.assign(new Error('connect ECONNREFUSED'), { code: 'UNAVAILABLE' });
    const daemon = { ingestText: vi.fn().mockRejectedValue(down) } as unknown as DaemonClient;
    const sm = state();

    await update(daemon, sm);

    expect(JSON.stringify(vi.mocked(sm.enqueueUnified).mock.calls[0])).toContain('Use uv');
  });
});
