/**
 * Tests for the ScratchpadTool (list / update / delete).
 *
 * Mutations enqueue to the unified queue (item_type "text") scoped to the
 * resolved tenant; the entry is identified by its current content. list scrolls
 * the scratchpad Qdrant collection filtered by tenant.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { ServerComponents } from '../../src/server-factory.js';
import type { SessionState } from '../../src/server-types.js';
import { routeTool } from '../../src/tool-dispatcher.js';
import { ScratchpadTool } from '../../src/tools/scratchpad.js';
import type { SqliteStateManager } from '../../src/clients/sqlite-state-manager.js';
import type { ProjectDetector } from '../../src/utils/project-detector.js';

let lastScrollFilter: unknown;
let lastScrollRequest: ScrollReq | undefined;

/**
 * Contents that "exist" in the mock store. The noteExists() pre-check scrolls
 * with a tenant + content filter (2 `must` entries); a content not in this set
 * returns zero points so the delete/update fails loudly instead of no-op'ing.
 */
const EXISTING_CONTENTS = new Set(['a note', 'old text', 'x']);

interface MatchCond {
  match?: { value?: unknown };
}
interface ScrollReq {
  filter?: { must?: MatchCond[] };
  limit?: number;
  offset?: unknown;
}
interface RetrieveReq {
  ids?: Array<string | number>;
}

/** Points resolvable by id (the `retrieve` path used by id-addressed ops). */
const POINTS_BY_ID: Record<string, { content: string; tenant_id: string }> = {
  'pt-1': { content: 'a note', tenant_id: 't1' },
  'pt-old': { content: 'old text', tenant_id: 't1' },
  'pt-foreign': { content: 'someone else note', tenant_id: 't-other' },
};

const DEFAULT_POINT = {
  id: 'pt-1',
  payload: {
    content: 'a project note',
    title: 'T',
    tags: ['x'],
    created_at: '2026-06-04T00:00:00Z',
  },
};

/** Points a tenant-only (list) scroll returns — tests override per case. */
let listPoints: Array<{ id: string; payload: Record<string, unknown> }> = [DEFAULT_POINT];
/** next_page_offset the list scroll returns (null = no further page). */
let listNextPageOffset: unknown = null;
/** count() result; undefined makes count() reject (best-effort `total` path). */
let countResult: number | undefined = undefined;
/** When true, every read rejects the way the real client does with Qdrant stopped. */
let lookupFails = false;
const unreachable = (): Promise<never> =>
  Promise.reject(new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') }));

vi.mock('@qdrant/js-client-rest', () => ({
  QdrantClient: vi.fn().mockImplementation(() => ({
    scroll: vi.fn().mockImplementation((_coll: string, req: ScrollReq) => {
      lastScrollFilter = req.filter;
      lastScrollRequest = req;
      const must = req.filter?.must ?? [];
      if (lookupFails) return unreachable();
      // Existence pre-check (tenant + content) → 2 must entries. Echo a point
      // only when one of the matched values is a known-existing content.
      if (must.length >= 2) {
        const hit = must.some((c) => EXISTING_CONTENTS.has(c.match?.value as string));
        return Promise.resolve({ points: hit ? [DEFAULT_POINT] : [] });
      }
      // Tenant-only filter (list) → the configured page.
      return Promise.resolve({ points: listPoints, next_page_offset: listNextPageOffset });
    }),
    retrieve: vi.fn().mockImplementation((_coll: string, req: RetrieveReq) => {
      if (lookupFails) return unreachable();
      const id = String(req.ids?.[0] ?? '');
      const payload = POINTS_BY_ID[id];
      return Promise.resolve(payload ? [{ id, payload }] : []);
    }),
    count: vi
      .fn()
      .mockImplementation(() =>
        countResult === undefined
          ? Promise.reject(new Error('count unavailable'))
          : Promise.resolve({ count: countResult })
      ),
  })),
}));

function mockStateManager(): SqliteStateManager {
  return {
    enqueueUnified: vi.fn().mockResolvedValue({ status: 'ok', data: { queueId: 'q-1' } }),
    upsertScratchpadMirror: vi.fn(),
  } as unknown as SqliteStateManager;
}

function mockProjectDetector(): ProjectDetector {
  return {
    getProjectInfo: vi.fn().mockResolvedValue({ projectId: 'detected' }),
  } as unknown as ProjectDetector;
}

function enqueueCall(sm: SqliteStateManager): unknown[] {
  return (sm.enqueueUnified as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
}

describe('ScratchpadTool', () => {
  let sm: SqliteStateManager;
  let detector: ProjectDetector;
  let tool: ScratchpadTool;

  beforeEach(() => {
    vi.clearAllMocks();
    lastScrollRequest = undefined;
    listPoints = [DEFAULT_POINT];
    listNextPageOffset = null;
    countResult = undefined;
    lookupFails = false;
    sm = mockStateManager();
    detector = mockProjectDetector();
    tool = new ScratchpadTool({ qdrantUrl: 'http://localhost:6333' }, sm, detector);
  });

  it('delete enqueues a tenant-scoped delete op identified by content', async () => {
    const res = await tool.execute({ action: 'delete', content: 'a note', projectId: 't1' });

    expect(res.success).toBe(true);
    const call = enqueueCall(sm);
    expect(call[0]).toBe('text'); // item_type
    expect(call[1]).toBe('delete'); // op
    expect(call[2]).toBe('t1'); // tenant
    expect(call[4]).toMatchObject({ content: 'a note', source_type: 'scratchpad' });
  });

  it('delete without content is rejected (no destructive guess)', async () => {
    const res = await tool.execute({ action: 'delete', projectId: 't1' });
    expect(res.success).toBe(false);
    expect(sm.enqueueUnified).not.toHaveBeenCalled();
  });

  it('delete with non-matching content fails loudly instead of no-op enqueue', async () => {
    const res = await tool.execute({
      action: 'delete',
      content: 'truncated search hit…',
      projectId: 't1',
    });

    expect(res.success).toBe(false);
    expect(res.message).toMatch(/exact content/i);
    expect(sm.enqueueUnified).not.toHaveBeenCalled();
  });

  it('update with non-matching content fails before enqueue or mirror write', async () => {
    const res = await tool.execute({
      action: 'update',
      content: 'not the real note',
      newContent: 'whatever',
      projectId: 't1',
    });

    expect(res.success).toBe(false);
    expect(res.message).toMatch(/exact content/i);
    expect(sm.enqueueUnified).not.toHaveBeenCalled();
    expect(sm.upsertScratchpadMirror).not.toHaveBeenCalled();
  });

  it('update enqueues new content + old_content and refreshes the mirror', async () => {
    const res = await tool.execute({
      action: 'update',
      content: 'old text',
      newContent: 'new text',
      title: 'Title',
      tags: ['t'],
      projectId: 't1',
    });

    expect(res.success).toBe(true);
    const call = enqueueCall(sm);
    expect(call[1]).toBe('update');
    expect(call[2]).toBe('t1');
    expect(call[4]).toMatchObject({
      content: 'new text',
      old_content: 'old text',
      source_type: 'scratchpad',
      title: 'Title',
      tags: ['t'],
    });
    expect(sm.upsertScratchpadMirror).toHaveBeenCalledTimes(1);
  });

  it('update keeps the title and tags it was not given', async () => {
    // The daemon writes a new point and evicts the old one, so a field left out
    // of the payload is erased (reported twice by agents).
    const res = await tool.execute({
      action: 'update',
      content: 'old text',
      newContent: 'new text',
      projectId: 't1',
    });

    expect(res.success).toBe(true);
    expect(enqueueCall(sm)[4]).toMatchObject({ title: 'T', tags: ['x'] });
    expect(sm.upsertScratchpadMirror).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'T', tags: '["x"]' })
    );
  });

  it('update replaces only the field it was given, and an empty value clears it', async () => {
    const update = { action: 'update', content: 'old text', newContent: 'n', projectId: 't1' };
    await tool.execute({ ...update, title: 'New' } as never);
    await tool.execute({ ...update, title: '', tags: [] } as never);

    const calls = vi.mocked(sm.enqueueUnified).mock.calls;
    expect(calls[0]?.[4]).toMatchObject({ title: 'New', tags: ['x'] });
    expect(calls[1]?.[4]).not.toHaveProperty('title');
    expect(calls[1]?.[4]).not.toHaveProperty('tags');
  });

  it('update keeps the title and tags a client sent as null', async () => {
    // It used to die on `null.trim()` and leave the note unchanged.
    const components = {
      scratchpadTool: tool,
      daemonClient: {
        logSearchEvent: vi.fn().mockResolvedValue(undefined),
        updateSearchEvent: vi.fn().mockResolvedValue(undefined),
      },
    } as unknown as ServerComponents;
    const args = { action: 'update', content: 'old text', newContent: 'n', projectId: 't1' };

    const res = await routeTool(
      'scratchpad',
      { ...args, title: null, tags: null },
      components,
      {} as SessionState
    );

    expect(res).toMatchObject({ success: true });
    expect(enqueueCall(sm)[4]).toMatchObject({ content: 'n', title: 'T', tags: ['x'] });
  });

  it('update refuses rather than erase metadata it could not read', async () => {
    lookupFails = true;
    const update = { action: 'update', content: 'old text', newContent: 'n', projectId: 't1' };

    const partial = await tool.execute({ ...update, title: 'T2' } as never);
    expect(partial.success).toBe(false);
    expect(partial.message).toMatch(/title and tags could not be read/);
    expect(sm.enqueueUnified).not.toHaveBeenCalled();

    // Nothing to lose when the caller states both.
    const full = await tool.execute({ ...update, title: 'T2', tags: ['a'] } as never);
    expect(full.success).toBe(true);
  });

  it('delete still goes through when the lookup fails', async () => {
    lookupFails = true;
    const res = await tool.execute({ action: 'delete', content: 'a note', projectId: 't1' });
    expect(res.success).toBe(true);
  });

  it.each(['delete', 'update'])('%s by id does not call an unread note missing', async (action) => {
    lookupFails = true;

    const res = await tool.execute({
      action,
      id: 'pt-1',
      newContent: 'n',
      projectId: 't1',
    } as never);

    expect(res.success).toBe(false);
    expect(res.message).toBe(
      'Could not read the scratchpad entry with point id "pt-1", so nothing was changed: ' +
        'Qdrant is unreachable (connect ECONNREFUSED)'
    );
    expect(sm.enqueueUnified).not.toHaveBeenCalled();
  });

  it('list says why it failed', async () => {
    lookupFails = true;

    const res = await tool.execute({ action: 'list', projectId: 't1' });

    expect(res).toMatchObject({
      success: false,
      message: 'Failed to list scratchpad entries: Qdrant is unreachable (connect ECONNREFUSED)',
    });
  });

  it('an empty list keeps the unresolved-project caveat in summary mode', async () => {
    // Summary is the default, and its how-to line used to overwrite the caveat.
    listPoints = [];
    vi.mocked(detector.getProjectInfo).mockResolvedValue(null);
    const res = await tool.execute({ action: 'list' });
    expect(res.count).toBe(0);
    expect(res.hint).toMatch(/not evidence/i);
  });

  it('an empty list for an unregistered projectId says the id is wrong', async () => {
    listPoints = [];
    Object.assign(sm, {
      getProjectById: vi.fn(() => ({ status: 'ok', data: null })),
      listAllProjects: vi.fn(() => ({
        status: 'ok',
        data: [{ project_id: 'a1b2c3d4e5f6', project_path: '/repos/acme-shop' }],
      })),
    });
    const res = await tool.execute({ action: 'list', projectId: 'acme-shop' });
    expect(res.hint).toContain('"a1b2c3d4e5f6" (/repos/acme-shop)');
  });

  it('update without newContent is rejected', async () => {
    const res = await tool.execute({ action: 'update', content: 'old', projectId: 't1' });
    expect(res.success).toBe(false);
    expect(sm.enqueueUnified).not.toHaveBeenCalled();
  });

  it('list scrolls the scratchpad collection filtered by tenant', async () => {
    const res = await tool.execute({ action: 'list', projectId: 't1', limit: 10 });

    expect(res.success).toBe(true);
    expect(res.count).toBe(1);
    // Summary is the default: preview + content_length instead of a full body.
    expect(res.entries?.[0]).toMatchObject({
      id: 'pt-1',
      preview: 'a project note',
      content_length: 'a project note'.length,
      title: 'T',
    });
    expect(res.entries?.[0]?.content).toBeUndefined();
    expect(res.hint).toMatch(/summary:false/);
    // tenant filter applied
    expect(JSON.stringify(lastScrollFilter)).toContain('t1');
  });

  it('list summary:false returns full note bodies (no preview fields)', async () => {
    const res = await tool.execute({ action: 'list', projectId: 't1', summary: false });

    expect(res.success).toBe(true);
    expect(res.entries?.[0]).toMatchObject({ id: 'pt-1', content: 'a project note' });
    expect(res.entries?.[0]?.preview).toBeUndefined();
    expect(res.hint).toBeUndefined();
  });

  it('list caps summary previews at 200 chars while reporting the full length', async () => {
    const bigContent = 'y'.repeat(5000);
    listPoints = [{ id: 'pt-big', payload: { content: bigContent } }];

    const res = await tool.execute({ action: 'list', projectId: 't1' });

    expect(res.entries?.[0]?.preview).toHaveLength(200);
    expect(res.entries?.[0]?.content_length).toBe(5000);
  });

  it('list never cuts an emoji in half', async () => {
    listPoints = [{ id: 'pt-emoji', payload: { content: `${'y'.repeat(199)}🚀 shipped` } }];

    const res = await tool.execute({ action: 'list', projectId: 't1' });

    expect(res.entries?.[0]?.preview).toBe('y'.repeat(199));
  });

  it('default summary list of many large notes stays under the response budget (66k-chars regression)', async () => {
    listPoints = Array.from({ length: 30 }, (_, i) => ({
      id: `pt-${i}`,
      payload: { content: `note ${i} `.padEnd(3000, 'z'), title: `Note ${i}` },
    }));

    const res = await tool.execute({ action: 'list', projectId: 't1', limit: 30 });

    expect(res.success).toBe(true);
    expect(res.count).toBe(30); // nothing dropped — summaries fit
    expect(res.budget_truncated).toBeUndefined();
    expect(JSON.stringify(res.entries).length).toBeLessThan(24000);
  });

  it('list enforces the byte budget on full bodies: drops the tail, reports it, resumes at the first dropped id', async () => {
    listPoints = Array.from({ length: 3 }, (_, i) => ({
      id: `pt-${i}`,
      payload: { content: 'x'.repeat(300) },
    }));

    const res = await tool.execute({
      action: 'list',
      projectId: 't1',
      summary: false,
      maxResponseBytes: 400,
    });

    expect(res.success).toBe(true);
    expect(res.count).toBe(1); // >=1 always kept
    expect(res.budget_truncated).toEqual({ dropped: 2 });
    // Cursor resumes AT the first dropped entry — budget pagination is lossless.
    expect(res.next_cursor).toBe('pt-1');
  });

  it('list passes the cursor as scroll offset and surfaces next_page_offset as next_cursor', async () => {
    listNextPageOffset = 'pt-9';

    const res = await tool.execute({ action: 'list', projectId: 't1', cursor: 'pt-5' });

    expect(lastScrollRequest?.offset).toBe('pt-5');
    expect(res.next_cursor).toBe('pt-9');
  });

  it('list surfaces write-time provenance fields when stamped, and omits them when absent', async () => {
    listPoints = [
      {
        id: 'pt-prov',
        payload: {
          content: 'note with provenance',
          origin_branch: 'feat/x',
          origin_cwd: '/home/u/repos/proj',
          origin_worktree: false,
        },
      },
      { id: 'pt-legacy', payload: { content: 'pre-provenance note' } },
    ];

    const res = await tool.execute({ action: 'list', projectId: 't1' });

    expect(res.entries?.[0]).toMatchObject({
      id: 'pt-prov',
      origin_branch: 'feat/x',
      origin_cwd: '/home/u/repos/proj',
      origin_worktree: false,
    });
    // Absent provenance means "unknown", not fabricated fields.
    expect(res.entries?.[1]?.origin_branch).toBeUndefined();
    expect(res.entries?.[1]?.origin_worktree).toBeUndefined();
  });

  it('list reports the tenant total when the count API is available, and omits it when not', async () => {
    countResult = 7;
    const withCount = await tool.execute({ action: 'list', projectId: 't1' });
    expect(withCount.total).toBe(7);

    countResult = undefined; // count() rejects → best-effort omission, list still succeeds
    const withoutCount = await tool.execute({ action: 'list', projectId: 't1' });
    expect(withoutCount.success).toBe(true);
    expect(withoutCount.total).toBeUndefined();
  });

  it('resolves the tenant from the project detector when no projectId is given', async () => {
    await tool.execute({ action: 'delete', content: 'x' });
    expect(detector.getProjectInfo).toHaveBeenCalled();
    expect(enqueueCall(sm)[2]).toBe('detected');
  });

  it('delete by point id resolves the content and enqueues the same flow', async () => {
    const res = await tool.execute({ action: 'delete', id: 'pt-1', projectId: 't1' });

    expect(res.success).toBe(true);
    const call = enqueueCall(sm);
    expect(call[1]).toBe('delete');
    expect(call[4]).toMatchObject({ content: 'a note', source_type: 'scratchpad' });
  });

  it('delete by id refuses a point belonging to another tenant (no cross-tenant leak)', async () => {
    const res = await tool.execute({ action: 'delete', id: 'pt-foreign', projectId: 't1' });

    expect(res.success).toBe(false);
    expect(res.message).toMatch(/point id/i);
    expect(sm.enqueueUnified).not.toHaveBeenCalled();
  });

  it('delete by unknown id fails loudly', async () => {
    const res = await tool.execute({ action: 'delete', id: 'pt-nope', projectId: 't1' });

    expect(res.success).toBe(false);
    expect(res.message).toMatch(/point id/i);
    expect(sm.enqueueUnified).not.toHaveBeenCalled();
  });

  it('update by point id enqueues new content + resolved old_content', async () => {
    const res = await tool.execute({
      action: 'update',
      id: 'pt-old',
      newContent: 'new text',
      projectId: 't1',
    });

    expect(res.success).toBe(true);
    const call = enqueueCall(sm);
    expect(call[1]).toBe('update');
    expect(call[4]).toMatchObject({
      content: 'new text',
      old_content: 'old text',
      source_type: 'scratchpad',
    });
  });

  it('verbatim content wins over id when both are given', async () => {
    const res = await tool.execute({
      action: 'delete',
      content: 'a note',
      id: 'pt-old',
      projectId: 't1',
    });

    expect(res.success).toBe(true);
    expect(enqueueCall(sm)[4]).toMatchObject({ content: 'a note' });
  });
});
