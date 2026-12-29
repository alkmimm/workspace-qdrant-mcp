/**
 * An explicit `projectId` that names no registered project must be REFUSED, on
 * every surface that takes one, with the id to pass instead.
 *
 * Measured 2026-12-21: `search {projectId:"acme-shop"}` (the repo's name, not its
 * tenant id) answered `status:"ok"` with zero hits, and `grep` said the pattern
 * "may be genuinely absent" — 14 searches in a week read a typo as a fact about
 * the code. The same slip on a create filed the entry under a tenant nothing
 * reads, and reported success.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { DaemonClient } from '../../src/clients/daemon-client.js';
import type { SqliteStateManager } from '../../src/clients/sqlite-state-manager.js';
import { TENANT_FEEDBACK, TENANT_GLOBAL } from '../../src/constants/tenants.js';
import type { ServerComponents } from '../../src/server-factory.js';
import type { SessionState } from '../../src/server-types.js';
import { storeScratchpad, storeUrl } from '../../src/store-handlers.js';
import { routeTool } from '../../src/tool-dispatcher.js';
import { resolveProjectIdentity } from '../../src/tools/branch-scope.js';
import { handleGraph } from '../../src/tools/graph.js';
import { GrepTool } from '../../src/tools/grep.js';
import { ListFilesTool } from '../../src/tools/list-files/index.js';
import { checkProjectId, unknownProjectIdMessage } from '../../src/tools/project-id-check.js';
import { RetrieveTool } from '../../src/tools/retrieve.js';
import { RulesTool } from '../../src/tools/rules.js';
import { SearchTool } from '../../src/tools/search.js';
import type { ProjectDetector } from '../../src/utils/project-detector.js';

const ACME = { project_id: 'a1b2c3d4e5f6', project_path: '/repos/acme-shop' };
const REGISTRY = [
  // A stale second registration of the same project: one id, a longer path.
  { project_id: 'a1b2c3d4e5f6', project_path: '/home/u/.old-checkouts/w1/acme-shop' },
  ACME,
  { project_id: '0f9e8d7c6b5a', project_path: '/repos/billing-api' },
];

const scroll = vi.fn();
const qdrantRetrieve = vi.fn();
const vectorSearch = vi.fn();
vi.mock('@qdrant/js-client-rest', () => ({
  QdrantClient: vi.fn().mockImplementation(() => ({
    scroll,
    retrieve: qdrantRetrieve,
    search: vectorSearch,
    count: vi.fn().mockResolvedValue({ count: 0 }),
    getCollection: vi.fn().mockResolvedValue({ status: 'green' }),
  })),
}));

function stateManager(overrides: Record<string, unknown> = {}): SqliteStateManager {
  return {
    getProjectById: vi.fn((id: string) => ({
      status: 'ok',
      data: [ACME, ...REGISTRY].find((p) => p.project_id === id) ?? null,
    })),
    listAllProjects: vi.fn(() => ({ status: 'ok', data: REGISTRY })),
    getWatchFolderIdByTenantId: vi.fn().mockReturnValue(null),
    getBaseBranch: vi.fn().mockReturnValue(null),
    enqueueUnified: vi.fn().mockResolvedValue({ status: 'ok', data: { queueId: 'q-1' } }),
    logSearchEvent: vi.fn(),
    updateSearchEvent: vi.fn(),
    updateSearchEventEconomy: vi.fn(),
    upsertScratchpadMirror: vi.fn(),
    upsertRulesMirror: vi.fn(),
    ...overrides,
  } as unknown as SqliteStateManager;
}

/** Resolves nothing: an explicit id must never be rescued by the cwd. */
const detector = {
  findProjectRoot: vi.fn().mockReturnValue(null),
  getProjectInfo: vi.fn().mockResolvedValue(null),
} as unknown as ProjectDetector;

/** Every daemon method exists and records its calls. */
function daemonClient(): { daemon: DaemonClient; called: (name: string) => boolean } {
  const calls = new Set<string>();
  const daemon = new Proxy({} as Record<string, unknown>, {
    get(_target, prop: string | symbol) {
      if (typeof prop === 'symbol' || prop === 'then') return undefined;
      return () => {
        calls.add(prop);
        return Promise.resolve(undefined);
      };
    },
  }) as unknown as DaemonClient;
  return { daemon, called: (name) => calls.has(name) };
}

const session = {
  projectId: null,
  currentBranch: null,
  isWorktree: false,
} as unknown as SessionState;
const QDRANT = { qdrantUrl: 'http://localhost:6333' };

/** The refusal names the slip and the id that fixes it. */
function expectNamesTheId(text: unknown): void {
  expect(text).toMatch(/projectId "acme-shop" is not a registered project/);
  expect(text).toContain('"a1b2c3d4e5f6" (/repos/acme-shop)');
}

/** The outcomes the daemon's sampler counts as a miss (`background.rs`). */
function expectRecordedAs(
  state: SqliteStateManager,
  outcome: 'unresolved_tenant' | 'unresolved_project'
): void {
  expect(state.updateSearchEvent).toHaveBeenCalledTimes(1);
  expect(state.updateSearchEvent).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ resultCount: 0, latencyMs: expect.any(Number), outcome })
  );
}

beforeEach(() => {
  scroll.mockReset().mockResolvedValue({ points: [] });
  qdrantRetrieve.mockReset().mockResolvedValue([]);
  vectorSearch.mockReset().mockResolvedValue([]);
});

describe('checkProjectId', () => {
  it('accepts a registered id and returns its path', () => {
    expect(checkProjectId('0f9e8d7c6b5a', stateManager())).toEqual({
      projectPath: '/repos/billing-api',
    });
  });

  it('names the tenant id for a project name, once, by its shortest path', () => {
    const { problem } = checkProjectId('acme-shop', stateManager());
    expectNamesTheId(problem);
    expect(problem).not.toContain('.old-checkouts');
  });

  it('accepts the synthetic tenants, which no project backs', () => {
    for (const tenant of [TENANT_GLOBAL, TENANT_FEEDBACK]) {
      expect(checkProjectId(tenant, stateManager())).toEqual({});
    }
  });

  it('refuses nothing when the registry did not answer', () => {
    const degraded = stateManager({
      getProjectById: vi.fn(() => ({ status: 'degraded', data: null })),
    });
    const failing = stateManager({
      getProjectById: vi.fn(() => {
        throw new Error('database is locked');
      }),
    });
    expect(checkProjectId('acme-shop', degraded)).toEqual({});
    expect(checkProjectId('acme-shop', failing)).toEqual({});
    expect(checkProjectId('acme-shop', undefined)).toEqual({});
  });

  it('lists every project of that name, and says how to find one when none fits', () => {
    const clones = [
      { projectId: 'aaa', projectPath: '/a/app' },
      { projectId: 'bbb', projectPath: '/b/App/' },
    ];
    expect(unknownProjectIdMessage('app', clones)).toContain('"aaa" (/a/app) or "bbb" (/b/App/)');
    expect(unknownProjectIdMessage('nope', clones)).toContain('list_projects');
  });

  it('matches a project given by its path', () => {
    expectNamesTheIdForPath(
      unknownProjectIdMessage('/repos/acme-shop/', [
        { projectId: 'a1b2c3d4e5f6', projectPath: '/repos/acme-shop' },
      ])
    );
  });
});

function expectNamesTheIdForPath(text: string): void {
  expect(text).toContain('Pass projectId "a1b2c3d4e5f6" (/repos/acme-shop)');
}

describe('reads refuse an unregistered projectId', () => {
  it('resolver: resolves to nothing and says why, without consulting the cwd', async () => {
    const identity = await resolveProjectIdentity(detector, 'acme-shop', true, stateManager());
    expect(identity.projectId).toBeUndefined();
    expectNamesTheId(identity.problem);
    expect(detector.getProjectInfo).not.toHaveBeenCalled();
  });

  it.each([false, true])('search (exact: %s)', async (exact) => {
    const { daemon, called } = daemonClient();
    const state = stateManager();
    const tool = new SearchTool(QDRANT, daemon, state, detector);

    const result = await tool.search({ query: 'needle', projectId: 'acme-shop', exact });

    expect(result.status).toBe('uncertain');
    expectNamesTheId(result.status_reason);
    expect(result.project_source).toBe('unresolved');
    expectRecordedAs(state, 'unresolved_tenant');
    expect(called('embedText')).toBe(false);
    expect(called('textSearch')).toBe(false);
  });

  it('grep', async () => {
    const { daemon, called } = daemonClient();
    const result = await new GrepTool(daemon, detector, stateManager()).grep({
      pattern: 'needle',
      projectId: 'acme-shop',
    });

    expect(result.success).toBe(false);
    expectNamesTheId(result.message);
    expect(called('textSearch')).toBe(false);
  });

  it('list', async () => {
    const state = stateManager();
    const result = await new ListFilesTool(state, detector).list({ projectId: 'acme-shop' });
    expect(result.success).toBe(false);
    expectNamesTheId(result.message);
    expectRecordedAs(state, 'unresolved_project');
  });

  it('list of a registered project the daemon does not watch', async () => {
    const state = stateManager();
    const result = await new ListFilesTool(state, detector).list({ projectId: ACME.project_id });
    expect(result.message).toMatch(/not found in database/i);
    expectRecordedAs(state, 'unresolved_project');
  });

  it('graph', async () => {
    const { daemon, called } = daemonClient();
    await expect(
      handleGraph({ action: 'stats', projectId: 'acme-shop' }, daemon, detector, stateManager())
    ).rejects.toThrow(/"a1b2c3d4e5f6" \(\/repos\/acme-shop\)/);
    expect(called('getGraphStats')).toBe(false);
  });

  it.each([
    ['by id', { documentId: 'p-1' }],
    ['by path', { filePath: 'README.md' }],
    ['by filter', { filter: { language: 'rust' } }],
  ])('retrieve %s', async (_label, lookup) => {
    const { daemon } = daemonClient();
    const tool = new RetrieveTool(QDRANT, detector, daemon, stateManager());

    const result = await tool.retrieve({ ...lookup, projectId: 'acme-shop' });

    expect(result.success).toBe(false);
    expectNamesTheId(result.message);
    expect(scroll).not.toHaveBeenCalled();
    expect(qdrantRetrieve).not.toHaveBeenCalled();
  });

  it('rules list', async () => {
    const { daemon } = daemonClient();
    const result = await new RulesTool(QDRANT, daemon, stateManager(), detector).execute({
      action: 'list',
      scope: 'project',
      projectId: 'acme-shop',
    });
    expect(result.success).toBe(false);
    expectNamesTheId(result.message);
  });
});

describe('retrieve by path never runs without a tenant', () => {
  // The path locator used to run BEFORE the unresolved-project refusal, and the
  // filter builder drops the tenant clause when there is no id: the same
  // relative path of any indexed project matched.
  it.each([
    ['projects', { filePath: 'README.md' }],
    ['scratchpad', { filePath: 'README.md', collection: 'scratchpad' as const }],
    ['libraries', { filePath: 'README.md', collection: 'libraries' as const }],
  ])('%s', async (_label, options) => {
    const { daemon } = daemonClient();
    const tool = new RetrieveTool(QDRANT, detector, daemon, stateManager());

    const result = await tool.retrieve(options);

    expect(result.success).toBe(false);
    expect(scroll).not.toHaveBeenCalled();
  });
});

describe('creates refuse an unregistered projectId', () => {
  it('store scratchpad', async () => {
    const state = stateManager();
    const args = { content: 'note', projectId: 'acme-shop' };
    const result = await storeScratchpad(args, state, detector, session);

    expect(result.success).toBe(false);
    expectNamesTheId(result.message);
    expect(state.enqueueUnified).not.toHaveBeenCalled();
  });

  it('store url', async () => {
    const state = stateManager();
    const args = { url: 'https://example.com/doc', projectId: 'acme-shop' };
    const result = await storeUrl(args, state, detector, session);

    expect(result.success).toBe(false);
    expectNamesTheId(result.message);
    expect(state.enqueueUnified).not.toHaveBeenCalled();
  });

  it('store library forProject', async () => {
    const store = vi.fn();
    const components = {
      stateManager: stateManager(),
      projectDetector: detector,
      storeTool: { store },
    } as unknown as ServerComponents;

    const result = (await routeTool(
      'store',
      { type: 'library', content: 'doc', forProject: true, projectId: 'acme-shop' },
      components,
      session
    )) as { success: boolean; message: string };

    expect(result.success).toBe(false);
    expectNamesTheId(result.message);
    expect(store).not.toHaveBeenCalled();
  });

  it('rules add', async () => {
    const { daemon, called } = daemonClient();
    const state = stateManager();
    const result = await new RulesTool(QDRANT, daemon, state, detector).execute({
      action: 'add',
      label: 'use-uv',
      content: 'Use uv',
      scope: 'project',
      projectId: 'acme-shop',
    });

    expect(result.success).toBe(false);
    expectNamesTheId(result.message);
    expect(called('ingestText')).toBe(false);
    expect(state.enqueueUnified).not.toHaveBeenCalled();
  });

  it('still files a note under a registered id', async () => {
    const state = stateManager();
    const args = { content: 'note', projectId: 'a1b2c3d4e5f6' };
    const result = await storeScratchpad(args, state, detector, session);

    expect(result.success).toBe(true);
    expect(vi.mocked(state.enqueueUnified).mock.calls[0]?.[2]).toBe('a1b2c3d4e5f6');
  });
});
