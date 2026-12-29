/**
 * What `search_events` says about a search once it has answered.
 *
 * One search may run the ranked pipeline several times: the translated leg, the
 * all-branches retry, the probe that asks what the path filter hid. Each run used
 * to write the row, so the last to finish decided it, and an empty answer went
 * down with the probe's hit count. The exits that never reach the pipeline
 * (refused tenant, failed embedding, exception) left the row open. Either way the
 * search was missing from the empty and unresolved counts.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DaemonClient } from '../../src/clients/daemon-client.js';
import type { SqliteStateManager } from '../../src/clients/sqlite-state-manager.js';
import { SearchTool, type SearchOptions } from '../../src/tools/search.js';
import type { ProjectDetector } from '../../src/utils/project-detector.js';

const vectorSearch = vi.fn();
const scroll = vi.fn();
vi.mock('@qdrant/js-client-rest', () => ({
  QdrantClient: vi.fn().mockImplementation(() => ({
    search: vectorSearch,
    scroll,
    retrieve: vi.fn().mockResolvedValue([]),
    getCollection: vi.fn().mockResolvedValue({ status: 'green' }),
  })),
}));

const embedText = vi.fn();
const updateSearchEvent = vi.fn();
const getBaseBranch = vi.fn();
const getActiveBasePoints = vi.fn();
const countCloneInstancesByTenantId = vi.fn();

const point = (id: string, path: string): Record<string, unknown> => ({
  id,
  score: 0.91234,
  payload: { content: `needle in ${path}`, relative_path: path, tenant_id: 'p' },
});

function searchTool(projectId: string | undefined = 'p'): SearchTool {
  const daemon = {
    embedText,
    generateSparseVector: vi.fn().mockResolvedValue({ success: false }),
  } as unknown as DaemonClient;
  const stateManager = {
    logSearchEvent: vi.fn(),
    updateSearchEvent,
    updateSearchEventEconomy: vi.fn(),
    getWatchFolderIdByTenantId: vi.fn().mockReturnValue('w'),
    getBaseBranch,
    getProjectById: vi.fn().mockReturnValue({ data: null }),
    getActiveBasePoints,
    countCloneInstancesByTenantId,
  } as unknown as SqliteStateManager;
  const detector = {
    findProjectRoot: vi.fn().mockReturnValue(null),
    getProjectInfo: vi
      .fn()
      .mockResolvedValue(projectId ? { projectId, projectPath: '/repos/acme-shop' } : null),
  } as unknown as ProjectDetector;
  return new SearchTool({ qdrantUrl: 'http://localhost:6333' }, daemon, stateManager, detector);
}

const search = (options: Partial<SearchOptions> = {}, tool = searchTool()) =>
  tool.search({ query: 'needle', includeScratchpad: false, ...options });

/** The one write that closed the row. */
function recorded(): Record<string, unknown> {
  expect(updateSearchEvent).toHaveBeenCalledTimes(1);
  const [eventId, update] = updateSearchEvent.mock.calls[0] as [string, Record<string, unknown>];
  expect(eventId).toEqual(expect.any(String));
  expect(update['latencyMs']).toEqual(expect.any(Number));
  return update;
}

beforeEach(() => {
  updateSearchEvent.mockReset();
  vectorSearch.mockReset().mockResolvedValue([]);
  scroll.mockReset().mockResolvedValue({ points: [] });
  embedText.mockReset().mockResolvedValue({ success: true, embedding: [0.1, 0.2] });
  getBaseBranch.mockReset().mockReturnValue(null);
  getActiveBasePoints.mockReset().mockReturnValue([]);
  countCloneInstancesByTenantId.mockReset().mockReturnValue(0);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/** Two clones and more active base points than a filter takes. */
function degradeBasePoints(): void {
  countCloneInstancesByTenantId.mockReturnValue(2);
  getActiveBasePoints.mockReturnValue(Array.from({ length: 501 }, (_, i) => `point-${i}`));
}

describe('a search closes its telemetry row with what it found', () => {
  it('records the hits it returned', async () => {
    vectorSearch.mockResolvedValue([point('a', 'src/a.ts'), point('b', 'src/b.ts')]);

    const { results } = await search();

    expect(results).toHaveLength(2);
    const { resultCount, topResultRefs, outcome } = recorded();
    expect(resultCount).toBe(2);
    expect(JSON.parse(topResultRefs as string)).toEqual(
      results.map(({ id }) => ({ id, score: 0.912, collection: 'projects' }))
    );
    expect(outcome).toBeUndefined();
  });

  it('records a refusal as an unresolved tenant', async () => {
    await search({}, searchTool(''));

    expect(recorded()).toMatchObject({ resultCount: 0, outcome: 'unresolved_tenant' });
  });

  it('records the answer that replaced a failed embedding', async () => {
    embedText.mockRejectedValue(new Error('embedding backend down'));
    scroll.mockResolvedValue({ points: [point('a', 'src/a.ts')] });

    const { results } = await search();

    expect(results).toHaveLength(1);
    const { resultCount, outcome } = recorded();
    expect(resultCount).toBe(1);
    expect(outcome).toBeUndefined();
  });

  it('records a failed embedding as an error when its fallback found nothing', async () => {
    embedText.mockRejectedValue(new Error('embedding backend down'));

    const { results, status } = await search();

    expect(results).toEqual([]);
    expect(status).toBe('uncertain');
    expect(recorded()).toMatchObject({ resultCount: 0, outcome: 'error' });
  });

  it('records a miss over degraded base points as a miss, uncertain as it is', async () => {
    degradeBasePoints();

    const { results, status } = await search();

    expect(results).toEqual([]);
    expect(status).toBe('uncertain');
    const { resultCount, outcome } = recorded();
    expect(resultCount).toBe(0);
    expect(outcome).toBeUndefined();
  });

  it('records a failed embedding as an error over degraded base points too', async () => {
    degradeBasePoints();
    embedText.mockRejectedValue(new Error('embedding backend down'));

    expect((await search()).results).toEqual([]);

    expect(recorded()).toMatchObject({ resultCount: 0, outcome: 'error' });
  });

  it.each([{ exact: false }, { exact: true }])(
    'records an exception as an error, and lets it through (exact: $exact)',
    async ({ exact }) => {
      getBaseBranch.mockImplementation(() => {
        throw new Error('database is locked');
      });

      await expect(search({ branch: 'feature', exact })).rejects.toThrow('database is locked');

      expect(recorded()).toMatchObject({ resultCount: 0, outcome: 'error' });
    }
  );

  it('records zero when only the probe for the path filter found something', async () => {
    vectorSearch.mockResolvedValue([point('a', 'docs/a.md')]);

    const { results } = await search({ pathGlob: 'src/**' });

    expect(results).toEqual([]);
    expect(vectorSearch.mock.calls.length).toBeGreaterThan(1); // the probe ran
    expect(recorded()['resultCount']).toBe(0);
  });

  it('records the fused list when a translated leg added hits', async () => {
    vi.stubEnv('WQM_QUERY_TRANSLATE', '1');
    const tool = searchTool();
    Object.assign(tool, { queryTranslator: { translateToEnglish: async () => 'order list' } });
    embedText.mockImplementation(({ text }: { text: string }) =>
      Promise.resolve({ success: true, embedding: text === 'order list' ? [1, 0] : [0, 1] })
    );
    vectorSearch.mockImplementation((_collection: string, request: { vector: unknown }) =>
      Promise.resolve(
        JSON.stringify(request.vector).includes('[1,0]')
          ? [point('a', 'src/a.ts'), point('b', 'src/b.ts')]
          : [point('c', 'src/c.ts')]
      )
    );

    const response = await search({ query: 'onde fica a lista de pedidos' }, tool);

    expect(response.translated_query).toBe('order list');
    expect(response.results).toHaveLength(3);
    expect(recorded()['resultCount']).toBe(3);
  });
});
