/**
 * A search that could not read Qdrant must not look like one that found nothing.
 *
 * The real js client talks to a local server that misbehaves on request, because
 * the failures are that library's: a stub rejecting with `new Error('down')` says
 * nothing about a refused connection, a hang or a 404 as the client reports them.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DaemonClient } from '../../src/clients/daemon-client.js';
import type { SearchDbReader } from '../../src/clients/search-db-reader.js';
import type { SqliteStateManager } from '../../src/clients/sqlite-state-manager.js';
import { SearchTool, type SearchOptions, type SearchResponse } from '../../src/tools/search.js';
import { logWarn } from '../../src/utils/logger.js';
import type { ProjectDetector } from '../../src/utils/project-detector.js';

vi.mock('../../src/utils/logger.js', async (original) => ({
  ...(await original<object>()),
  logWarn: vi.fn(),
}));

/** One request, as the fake Qdrant sees it. */
interface Asked {
  collection: string;
  /** `query` for a vector leg, `scroll` for the text fallback, `points` for a lookup by id. */
  operation: string;
  leg: string | undefined;
  /** False when widened to all branches, and always for what has none (libraries, notes). */
  onBranch: boolean;
  /** Whether the trunk may fill in for the branch. */
  onTrunk: boolean;
  vector: unknown;
  limit: number | undefined;
}
/** Points, a refusal, or no answer at all. */
type Reply = unknown[] | { status: number; error: string } | 'hang';

const BROKEN = { status: 500, error: 'Service internal error: disk I/O error' };
const WRONG_SIZE = { status: 400, error: 'Wrong input: expected dim: 768, got 2' };
const PROVIDER_DOWN = { success: false, embedding: [], error_message: 'provider timed out' };
const point = (path: string, branch: string | string[] = 'feature'): Record<string, unknown> => ({
  id: path,
  score: 0.9,
  payload: { content: `the needle in ${path}`, relative_path: path, tenant_id: 'p', branch },
});

let qdrant: (asked: Asked) => Reply;
let asked: Asked[];
let waiting: Set<http.ServerResponse>;
let mostWaiting: number;

const server = http.createServer((request, response) => {
  let raw = '';
  request.on('data', (chunk) => (raw += chunk));
  request.on('end', () => {
    const answer = (status: number, body: unknown): void => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    const [, , collection, , ...rest] = (request.url ?? '').split('?')[0]!.split('/');
    // The client asks for the server version when it is created.
    if (!collection) return answer(200, { title: 'qdrant', version: '1.20.0' });
    const body = JSON.parse(raw) as { using?: string; query?: unknown; limit?: number };
    const received: Asked = {
      collection,
      operation: rest[0] ?? 'points',
      leg: body.using,
      onBranch: raw.includes('"feature"'),
      onTrunk: raw.includes('"main"'),
      vector: body.query,
      limit: body.limit,
    };
    asked.push(received);
    const reply = qdrant(received);
    if (reply === 'hang') {
      // This test's own: what the one before left hanging may close only now.
      const current = waiting.add(response);
      mostWaiting = Math.max(mostWaiting, current.size);
      response.on('close', () => current.delete(response));
    } else if (!Array.isArray(reply)) {
      answer(reply.status, { status: { error: reply.error }, time: 0 });
    } else {
      answer(200, { result: received.operation === 'points' ? reply : { points: reply }, time: 0 });
    }
  });
});
let running: string;
let stopped: string;

async function listen(target: http.Server): Promise<string> {
  await new Promise<void>((done) => target.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
}
beforeAll(async () => {
  running = await listen(server);
  const closed = http.createServer();
  stopped = await listen(closed);
  await new Promise((done) => closed.close(done));
  // The client warns on the console when it cannot learn the server version.
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  vi.restoreAllMocks();
});

const embedText = vi.fn();
const generateSparseVector = vi.fn();
const updateSearchEvent = vi.fn();
const listChunkCandidates = vi.fn();
const getActiveBasePoints = vi.fn();
const countCloneInstancesByTenantId = vi.fn();
let trunk: string | null;

beforeEach(() => {
  qdrant = () => [];
  asked = [];
  trunk = null;
  waiting = new Set();
  mostWaiting = 0;
  embedText.mockReset().mockResolvedValue({ success: true, embedding: [0, 1] });
  generateSparseVector.mockReset().mockResolvedValue({ success: true, indices_values: { 7: 1 } });
  updateSearchEvent.mockReset();
  listChunkCandidates.mockReset().mockReturnValue({ data: [{ pointId: 'a'.repeat(32) }] });
  getActiveBasePoints.mockReset().mockReturnValue([]);
  countCloneInstancesByTenantId.mockReset().mockReturnValue(0);
  vi.mocked(logWarn).mockClear();
});
afterEach(() => vi.unstubAllEnvs());

/** Every branch but the one being searched has files in the index. */
const searchDbReader = {
  listBranchCounts: () => [{ branch: 'main', files: 9 }],
} as unknown as SearchDbReader;

function searchTool(qdrantUrl = running, qdrantTimeout = 5000): SearchTool {
  const daemon = { embedText, generateSparseVector } as unknown as DaemonClient;
  const stateManager = {
    logSearchEvent: vi.fn(),
    updateSearchEvent,
    updateSearchEventEconomy: vi.fn(),
    getWatchFolderIdByTenantId: () => 'w',
    getBaseBranch: () => trunk,
    getPathsTrackedOnBranch: () => new Set(['src/changed.ts']),
    getProjectById: () => ({ data: null }),
    getActiveBasePoints,
    countCloneInstancesByTenantId,
    listChunkCandidates,
    getMatchingTags: () => [],
    isConnected: () => true,
  } as unknown as SqliteStateManager;
  const detector = {
    findProjectRoot: () => null,
    getProjectInfo: () => Promise.resolve({ projectId: 'p', projectPath: '/repos/acme-shop' }),
  } as unknown as ProjectDetector;
  const config = { qdrantUrl, qdrantTimeout };
  return new SearchTool(config, daemon, stateManager, detector, searchDbReader);
}

/** A query that names a symbol of the index, whose chunk is then asked for by its id. */
const NAMES_A_SYMBOL = 'where is applyRankFusion';

const search = (
  options: Partial<SearchOptions> = {},
  tool = searchTool()
): Promise<SearchResponse> =>
  tool.search({ query: 'the needle', branch: 'feature', includeScratchpad: false, ...options });

/** What telemetry recorded, once: `error` for a failed search, nothing for a normal one. */
function outcome(): unknown {
  expect(updateSearchEvent).toHaveBeenCalledTimes(1);
  return (updateSearchEvent.mock.calls[0]![1] as { outcome?: string }).outcome;
}
const paths = ({ results }: SearchResponse): unknown[] =>
  results.map(({ metadata }) => metadata['relative_path']);

const FAILED = `Qdrant answered 500: ${BROKEN.error}`;
const INCOMPLETE = 'did not complete (see status_reason), so what it did not find may still exist.';
const USE_GREP = `${INCOMPLETE} For project code use \`grep\``;

describe('nothing could be read', () => {
  it.each(['semantic', 'hybrid', 'keyword'] as const)(
    'says that Qdrant is stopped (%s)',
    async (mode) => {
      const response = await search({ mode }, searchTool(stopped));

      expect(response).toMatchObject({
        results: [],
        status: 'uncertain',
        collections_searched: [],
      });
      expect(response.status_reason).toMatch(
        /^Not searched — projects: Qdrant is unreachable \(.*ECONNREFUSED.*\)$/
      );
      expect(response.hint).toContain(USE_GREP);
      expect(outcome()).toBe('error');
      expect(vi.mocked(logWarn).mock.calls).toEqual([
        [
          'Search did not complete',
          expect.objectContaining({ hits: 0, reason: response.status_reason }),
        ],
      ]);
    }
  );

  it.each(['vector', 'text'])(
    'waits for a hung Qdrant once, whatever it was asked for (by %s)',
    async (search_by) => {
      if (search_by === 'text') embedText.mockResolvedValue(PROVIDER_DOWN);
      qdrant = () => 'hang';

      // Long enough for a busy machine to deliver all the requests before it runs out.
      const tool = searchTool(running, 2000);
      const response = await search({ query: NAMES_A_SYMBOL, includeLibraries: true }, tool);

      expect(response).toMatchObject({ results: [], collections_searched: [] });
      expect(response.status_reason).toMatch(
        /Not searched — projects, libraries: Qdrant did not answer in time$/
      );
      // Two collections, and the symbol.
      expect(mostWaiting).toBe(3);
      expect(outcome()).toBe('error');
    }
  );

  it.each([
    { collection: 'projects', requests: ['points', 'query'] },
    { collection: 'libraries', requests: ['query'] },
  ])(
    "passes on Qdrant's refusal, and asks once ($collection)",
    async ({ collection, requests }) => {
      const error = `Not found: Collection \`${collection}\` doesn't exist!`;
      qdrant = () => ({ status: 404, error });

      // Each of these could have asked again: the path filter, the branch.
      const response = await search({ query: NAMES_A_SYMBOL, collection, pathGlob: 'src/**' });

      expect(response.status_reason).toBe(
        `Not searched — ${collection}: Qdrant answered 404: ${error}`
      );
      expect(response.hint).toMatch(/^This search did not complete/);
      expect(asked.map(({ operation }) => operation).sort()).toEqual(requests);
    }
  );

  it('names every cause when the two legs fail differently', async () => {
    qdrant = ({ leg }) => (leg === 'dense' ? WRONG_SIZE : BROKEN);

    const response = await search({ mode: 'hybrid' });

    expect(response.collections_searched).toEqual([]);
    expect(response.status_reason).toContain('Qdrant answered 400: Wrong input');
    expect(response.status_reason).toContain('Qdrant answered 500: Service internal error');
  });

  it('does not count a keyword leg that had no word to search as a read', async () => {
    generateSparseVector.mockResolvedValue({ success: true, indices_values: {} });
    qdrant = () => BROKEN;

    const response = await search({ mode: 'hybrid' });

    expect(asked.map(({ leg }) => leg)).toEqual(['dense']);
    expect(response.collections_searched).toEqual([]);
    expect(response.status_reason).toMatch(/^Not searched — projects: Qdrant answered 500/);
  });

  it('does not count a symbol that the index does not know as a read', async () => {
    listChunkCandidates.mockReturnValue({ data: [] });

    const response = await search({ query: NAMES_A_SYMBOL }, searchTool(stopped));

    expect(response.collections_searched).toEqual([]);
    expect(response.status_reason).toMatch(/^Not searched — projects: Qdrant is unreachable/);
  });

  it('does not count a collection as read when all it had was a symbol lookup', async () => {
    generateSparseVector.mockResolvedValue({ success: true, indices_values: {} });
    qdrant = () => BROKEN;

    const response = await search({ mode: 'keyword', query: NAMES_A_SYMBOL });

    expect(asked.map(({ operation }) => operation)).toEqual(['points']);
    expect(response.collections_searched).toEqual([]);
    expect(response.status_reason).toMatch(/^Not searched — projects: Qdrant answered 500/);
  });
});

describe('the project notes that come along', () => {
  /** `code` answers for everything but the notes. */
  const withNote = (code: (asked: Asked) => Reply): void => {
    qdrant = (request) =>
      request.collection === 'scratchpad' ? [point('note.md')] : code(request);
  };

  it('do not pass for an answer when the code could not be read', async () => {
    withNote(() => BROKEN);

    const response = await search({ includeScratchpad: true });

    expect(response).toMatchObject({ status: 'uncertain', collections_searched: ['scratchpad'] });
    expect(paths(response)).toEqual(['note.md']);
    expect(response.hint).toContain(USE_GREP);
    expect(outcome()).toBe('error');
  });

  it('do not stop the retry on all branches', async () => {
    withNote(({ onBranch }) => (onBranch ? [] : [point('src/other-branch.ts')]));

    const response = await search({ includeScratchpad: true });

    expect(paths(response)).toEqual(['src/other-branch.ts', 'note.md']);
  });

  it('are not hits that a path filter left out', async () => {
    withNote(() => []);

    const response = await search({ includeScratchpad: true, pathGlob: 'src/**' });

    expect(response.hint).toMatch(/^Branch "feature" has 0 files indexed/);
  });
});

describe('part of it was read', () => {
  it('keeps the hits of the leg that worked and names the other', async () => {
    qdrant = ({ leg }) => (leg === 'dense' ? WRONG_SIZE : [point('src/a.ts')]);

    const response = await search({ mode: 'hybrid' });

    expect(paths(response)).toEqual(['src/a.ts']);
    expect(response).toMatchObject({ status: 'uncertain', collections_searched: ['projects'] });
    expect(response.status_reason).toBe(
      'Not searched — projects (semantic): Qdrant answered 400: Wrong input: expected dim: 768, got 2'
    );
    expect(response).not.toHaveProperty('hint');
    expect(outcome()).toBeUndefined();
  });

  it.each([
    { mode: 'semantic' as const, lost: 'projects (semantic)' },
    { mode: 'hybrid' as const, lost: 'projects (semantic), projects (keyword)' },
    { mode: 'keyword' as const, lost: 'projects (keyword)' },
  ])('keeps the symbol that the query names ($mode)', async ({ mode, lost }) => {
    qdrant = ({ operation }) => (operation === 'points' ? [point('src/symbol.ts')] : BROKEN);

    const response = await search({ mode, query: NAMES_A_SYMBOL });

    expect(paths(response)).toEqual(['src/symbol.ts']);
    expect(response).toMatchObject({ status: 'uncertain', collections_searched: ['projects'] });
    expect(response.status_reason).toBe(`Not searched — ${lost}: ${FAILED}`);
  });

  it.each(['semantic', 'keyword'] as const)(
    'does not take a symbol that is gone for a miss on this branch (%s)',
    async (mode) => {
      qdrant = ({ operation }) => (operation === 'points' ? [] : BROKEN);

      const response = await search({ mode, query: NAMES_A_SYMBOL });

      expect(response).toMatchObject({ results: [], status: 'uncertain' });
      expect(response.hint).toMatch(/^This search did not complete/);
      expect(asked.map(({ operation }) => operation).sort()).toEqual(['points', 'query']);
    }
  );

  it('does not take the empty half for a miss on this branch', async () => {
    // The dense leg fails on the branch only: a retry on all branches would find
    // something and claim that this branch has no match.
    qdrant = ({ leg, onBranch }) => {
      if (leg !== 'dense') return [];
      return onBranch ? BROKEN : [point('src/other-branch.ts')];
    };

    const response = await search({ mode: 'hybrid' });

    expect(response).toMatchObject({ results: [], status: 'uncertain' });
    expect(response.hint).toMatch(/^This search did not complete/);
    expect(asked.every(({ onBranch }) => onBranch)).toBe(true);
    expect(outcome()).toBe('error');
  });

  it.each(['projects', 'libraries'])(
    'does not blame the path filter for what the lost half may have had (%s)',
    async (collection) => {
      qdrant = ({ leg }) => (leg === 'dense' ? BROKEN : [point('docs/b.md')]);

      const response = await search({ mode: 'hybrid', collection, pathGlob: 'src/**' });

      expect(response).toMatchObject({ results: [], status: 'uncertain' });
      expect(response.hint).toMatch(/^This search did not complete/);
      expect(asked.map(({ leg }) => leg).sort()).toEqual(['dense', 'sparse']);
    }
  );

  it.each([
    {
      broken: 'a library',
      options: { includeLibraries: true },
      fails: ({ collection }: Asked): boolean => collection === 'libraries',
    },
    {
      broken: 'the symbol lookup',
      options: { query: NAMES_A_SYMBOL },
      fails: ({ operation }: Asked): boolean => operation === 'points',
    },
    {
      broken: 'the keyword half',
      options: { mode: 'hybrid' as const },
      fails: ({ leg }: Asked): boolean => leg === 'sparse',
    },
  ])('still looks for the code on all branches without $broken', async ({ options, fails }) => {
    qdrant = (request) => {
      if (fails(request)) return BROKEN;
      return request.onBranch ? [] : [point('src/other-branch.ts')];
    };

    const response = await search(options);

    expect(paths(response)).toEqual(['src/other-branch.ts']);
    expect(response).toMatchObject({ status: 'uncertain', collections_searched: ['projects'] });
    expect(response.status_reason).toMatch(/^Not searched — .*: Qdrant answered 500/);
    expect(response.hint).toMatch(/widened to all branches/);
    expect(outcome()).toBeUndefined();
  });

  it.each([
    { includeLibraries: false, lost: 'projects (keyword)' },
    { includeLibraries: true, lost: 'projects (keyword), libraries' },
  ])('names $lost next to what all branches had', async ({ includeLibraries, lost }) => {
    // The keyword half fails on all branches only, the library from the start.
    qdrant = ({ collection, leg, onBranch }) => {
      if (collection === 'libraries') return BROKEN;
      if (onBranch) return [];
      return leg === 'sparse' ? BROKEN : [point('src/other-branch.ts')];
    };

    const response = await search({ mode: 'hybrid', includeLibraries });

    expect(paths(response)).toEqual(['src/other-branch.ts']);
    expect(response.status).toBe('uncertain');
    expect(response.status_reason).toBe(`Not searched — ${lost}: ${FAILED}`);
  });

  it.each([
    {
      lost: 'the symbol lookup',
      options: { query: NAMES_A_SYMBOL },
      reason: `projects (symbol lookup), libraries: ${FAILED}`,
    },
    {
      lost: 'the keyword vector',
      options: { mode: 'hybrid' as const },
      reason: `projects (keyword), libraries (keyword): provider timed out; libraries: ${FAILED}`,
    },
  ])('says once that $lost failed, here and on all branches', async ({ options, reason }) => {
    generateSparseVector.mockResolvedValue(PROVIDER_DOWN);
    qdrant = ({ collection, operation }) =>
      collection === 'libraries' || operation === 'points' ? BROKEN : [];

    const response = await search({ ...options, includeLibraries: true });

    const semantic = asked.filter((a) => a.collection === 'projects' && a.leg === 'dense');
    expect(semantic.map(({ onBranch }) => onBranch)).toEqual([true, false]);
    expect(response.status_reason).toBe(`Not searched — ${reason}`);
  });

  it('still says why the code was not found when only a library failed', async () => {
    qdrant = ({ collection }) => (collection === 'libraries' ? BROKEN : []);

    const response = await search({ includeLibraries: true });

    expect(response.hint).toMatch(/^Branch "feature" has 0 files indexed.* This search did not/);
    expect(response.status_reason).toBe(`Not searched — libraries: ${FAILED}`);
  });

  it('does not wait again for a library that failed', async () => {
    qdrant = ({ collection }) => (collection === 'libraries' ? BROKEN : []);

    // An empty answer asks twice more: on all branches, and without the path filter.
    await search({ includeLibraries: true, pathGlob: 'src/**' });

    expect(asked.map(({ collection }) => collection).sort()).toEqual([
      'libraries',
      'projects',
      'projects',
      'projects',
    ]);
  });

  it('names all that is missing, and where else to look for the code', async () => {
    qdrant = ({ collection, leg }) => (collection === 'libraries' || leg === 'dense' ? BROKEN : []);

    const response = await search({ mode: 'hybrid', includeLibraries: true });

    expect(response.status_reason).toBe(`Not searched — projects (semantic), libraries: ${FAILED}`);
    expect(response.hint).toContain(USE_GREP);
  });

  it.each([
    { broken: 'projects', found: 'docs/b.md', advice: USE_GREP },
    { broken: 'libraries', found: 'src/a.ts', advice: INCOMPLETE },
  ])('says that $broken is missing from the hits', async ({ broken, found, advice }) => {
    qdrant = ({ collection }) => (collection === broken ? BROKEN : [point(found)]);

    const response = await search({ includeLibraries: true });

    expect(paths(response)).toEqual([found]);
    expect(response.collections_searched).not.toContain(broken);
    expect(response.status_reason).toMatch(
      new RegExp(`^Not searched — ${broken}: Qdrant answered 500`)
    );
    expect(response.hint).toContain(advice);
    expect(response.hint?.includes('`grep`')).toBe(broken === 'projects');
    expect(outcome()).toBeUndefined();
  });

  it.each([
    { failed: 'Qdrant', cause: FAILED },
    { failed: 'its database', cause: 'database is locked' },
  ])('names a symbol lookup that $failed failed, next to the hits', async ({ failed, cause }) => {
    qdrant = ({ operation }) => (operation === 'points' ? BROKEN : [point('src/a.ts')]);
    if (failed === 'its database') {
      listChunkCandidates.mockImplementation(() => {
        throw new Error(cause);
      });
    }

    const response = await search({ query: NAMES_A_SYMBOL });

    expect(paths(response)).toEqual(['src/a.ts']);
    expect(response.status_reason).toBe(`Not searched — projects (symbol lookup): ${cause}`);
  });

  it.each([
    { mode: 'semantic' as const, lost: 'projects' },
    { mode: 'hybrid' as const, lost: 'projects (semantic)' },
  ])('says which part of a miss is certain when a retry lost $lost', async ({ mode, lost }) => {
    qdrant = ({ leg, onBranch }) => (leg === 'dense' && !onBranch ? BROKEN : []);

    const response = await search({ mode });

    expect(response).toMatchObject({ results: [], status: 'uncertain' });
    expect(response.collections_searched).toEqual(['projects']);
    expect(response.status_reason).toBe(
      'No match on branch "feature". The automatic retry on all branches did not complete: ' +
        `Not searched — ${lost}: ${FAILED}`
    );
    // Not "found on no other branch either", which is what the diagnosis would say.
    expect(response.hint).toMatch(/^This search did not complete/);
    expect(outcome()).toBe('error');
  });

  it('reports the failure next to the bypassed isolation between clones', async () => {
    countCloneInstancesByTenantId.mockReturnValue(2);
    getActiveBasePoints.mockReturnValue(Array.from({ length: 501 }, (_, i) => `point-${i}`));
    qdrant = () => BROKEN;

    const response = await search();

    expect(response.status_reason).toMatch(/^Not searched — projects: .*; .*isolation degraded/);
    expect(outcome()).toBe('error');
  });
});

describe("the trunk's copy of a file that this branch changed", () => {
  beforeEach(() => (trunk = 'main'));

  it.each([
    { search_by: 'vector', operation: 'query' },
    { search_by: 'text', operation: 'scroll' },
  ])('is not an answer for the branch (by $search_by)', async ({ operation }) => {
    if (operation === 'scroll') embedText.mockResolvedValue(PROVIDER_DOWN);
    qdrant = () => [point('src/same.ts', 'main'), point('src/changed.ts', 'main')];

    const response = await search();

    expect(asked).toMatchObject([{ operation, onBranch: true, onTrunk: true }]);
    expect(paths(response)).toEqual(['src/same.ts']);
  });

  it.each(['vector', 'text'])('is not the symbol that a query names (by %s)', async (search_by) => {
    if (search_by === 'text') embedText.mockResolvedValue(PROVIDER_DOWN);
    qdrant = ({ operation }) =>
      operation === 'points'
        ? [
            point('src/changed.ts', 'main'),
            point('src/same.ts', 'main'),
            point('src/elsewhere.ts', 'other'),
          ]
        : [];

    const response = await search({ query: NAMES_A_SYMBOL, fileType: 'code' });

    expect(listChunkCandidates).toHaveBeenCalledWith(
      expect.objectContaining({ branches: ['feature', 'main'], fileType: 'code' })
    );
    expect(paths(response)).toEqual(['src/same.ts']);
  });

  it.each(['vector', 'text'])("gives way to the branch's own (by %s)", async (search_by) => {
    if (search_by === 'text') embedText.mockResolvedValue(PROVIDER_DOWN);
    qdrant = () => [
      { ...point('src/changed.ts', 'main'), id: 'theirs' },
      { ...point('src/changed.ts'), id: 'own' },
    ];

    const response = await search();

    expect(response.results.map(({ id }) => id)).toEqual(['own']);
  });

  it('is withheld from the retry on all branches, which still says what it lost', async () => {
    qdrant = ({ leg, onBranch }) => {
      if (onBranch) return [];
      return leg === 'sparse' ? BROKEN : [point('src/changed.ts', 'main')];
    };

    const response = await search({ mode: 'hybrid' });

    expect(response).toMatchObject({ results: [], status: 'uncertain' });
    expect(response.hint).toMatch(/^1 match\(es\) were withheld.* This search did not complete/);
    expect(response.status_reason).toMatch(/retry on all branches .* projects \(keyword\): Qdrant/);
  });

  /** The keyword half fails on the branch only, so the retry finds what it would have found. */
  const foundByTheRetry = (...points: unknown[]): void => {
    qdrant = ({ leg, onBranch }) => {
      if (leg === 'dense') return [];
      return onBranch ? BROKEN : points;
    };
  };

  it.each([
    { on: 'no other branch', branches: ['feature'] },
    { on: 'many others', branches: ['a', 'b', 'c', 'feature'] },
  ])("is told from the branch's own copy, found by the retry (on $on)", async ({ branches }) => {
    foundByTheRetry(point('src/changed.ts', branches));

    const response = await search({ mode: 'hybrid' });

    expect(paths(response)).toEqual(['src/changed.ts']);
    expect(response.results[0]!.metadata).not.toHaveProperty('branch');
    expect(response.status).toBe('ok');
    expect(response.hint).not.toContain('withheld');
  });

  it("does not bring back the branch's own on the page after the last one", async () => {
    // Nothing failed: the first page had it already.
    const own = point('src/changed.ts');
    qdrant = ({ onBranch }) => (onBranch ? [own] : [point('src/other-branch.ts', 'other'), own]);

    const response = await search({ limit: 1, offset: 1 });

    expect(response).toMatchObject({ results: [], status: 'ok' });
  });

  it("does not hide that the branch's own copy was lost", async () => {
    foundByTheRetry(
      point('src/changed.ts', 'main'),
      point('src/changed.ts'),
      point('src/other-branch.ts', 'other')
    );

    const response = await search({ mode: 'hybrid' });

    expect(paths(response)).toEqual(['src/other-branch.ts']);
    expect(response.hint).toMatch(/1 match\(es\) were withheld/);
    expect(response.status).toBe('uncertain');
    expect(response.status_reason).toBe(`Not searched — projects (keyword): ${FAILED}`);
  });
});

describe('the translated query', () => {
  const translated = (vector: unknown): boolean =>
    ['[1,0]', '{"indices":[8],"values":[1]}'].includes(JSON.stringify(vector));
  function translatingTool(): SearchTool {
    vi.stubEnv('WQM_QUERY_TRANSLATE', '1');
    embedText.mockImplementation(({ text }: { text: string }) =>
      Promise.resolve({ success: true, embedding: text === 'order list' ? [1, 0] : [0, 1] })
    );
    generateSparseVector.mockImplementation(({ text }: { text: string }) =>
      Promise.resolve({ success: true, indices_values: { [text === 'order list' ? 8 : 7]: 1 } })
    );
    return Object.assign(searchTool(), {
      queryTranslator: { translateToEnglish: () => Promise.resolve('order list') },
    });
  }
  const query = 'onde fica a lista de pedidos';

  it('is reported when it failed and the original found nothing but a note', async () => {
    qdrant = ({ collection, vector }) => {
      if (collection === 'scratchpad') return [point('note.md')];
      return translated(vector) ? BROKEN : [];
    };

    const response = await search({ query, includeScratchpad: true }, translatingTool());

    expect(paths(response)).toEqual(['note.md']);
    expect(response.status).toBe('uncertain');
    expect(response.status_reason).toBe(`Translated query: Not searched — projects: ${FAILED}`);
    // Why the original found nothing is still known, and still said.
    expect(response.hint).toMatch(/^Branch "feature" has 0 files indexed.* This search did not/);
    expect(response.pipeline?.translation).toBe('leg-skipped');
    expect(outcome()).toBe('error');
  });

  it('adds nothing when the original failed as well', async () => {
    qdrant = ({ leg }) => (leg === 'dense' ? BROKEN : []);

    const response = await search({ query, mode: 'hybrid' }, translatingTool());

    expect(response.status_reason).toBe(`Not searched — projects (semantic): ${FAILED}`);
  });

  it('does not hide which collection the original query missed', async () => {
    qdrant = ({ collection, vector }) => {
      if (collection !== 'libraries') return [];
      return translated(vector) ? [point('docs/b.md')] : BROKEN;
    };

    const response = await search({ query, includeLibraries: true }, translatingTool());

    expect(paths(response)).toEqual(['docs/b.md']);
    expect(response.status).toBe('uncertain');
    expect(response.collections_searched).toEqual(['projects', 'libraries']);
    expect(response.status_reason).toBe(`Original query: Not searched — libraries: ${FAILED}`);
  });

  it.each([
    { mode: 'semantic' as const, reason: 'provider timed out', leg: 'leg-skipped' },
    {
      mode: 'hybrid' as const,
      reason: 'Not searched — projects (semantic): provider timed out',
      leg: 'translated',
    },
  ])('is reported when it could not be embedded ($mode)', async ({ mode, reason, leg }) => {
    const tool = translatingTool();
    embedText.mockImplementation(({ text }: { text: string }) =>
      Promise.resolve(text === 'order list' ? PROVIDER_DOWN : { success: true, embedding: [0, 1] })
    );

    const response = await search({ query, mode }, tool);

    expect(response).toMatchObject({ results: [], status: 'uncertain' });
    expect(response.status_reason).toBe(`Translated query: ${reason}`);
    expect(response.pipeline?.translation).toBe(leg);
  });

  it('does not stop the original from being retried on all branches', async () => {
    qdrant = ({ vector, onBranch }) => {
      if (translated(vector)) return BROKEN;
      return onBranch ? [] : [point('src/other-branch.ts')];
    };

    const response = await search({ query }, translatingTool());

    expect(paths(response)).toEqual(['src/other-branch.ts']);
    expect(response).toMatchObject({ status: 'ok', translated_query: 'order list' });
    expect(response.hint).toMatch(/widened to all branches/);
  });

  it.each([
    { mode: 'semantic' as const, half: 'dense', lost: 'libraries' },
    { mode: 'hybrid' as const, half: 'sparse', lost: 'libraries (keyword)' },
  ])('may have read $lost, whatever all branches had', async ({ mode, half, lost }) => {
    qdrant = ({ collection, leg, vector, onBranch }) => {
      if (collection === 'projects') return onBranch ? [] : [point('src/other-branch.ts')];
      return leg === half && !translated(vector) ? BROKEN : [];
    };

    const response = await search({ query, mode, includeLibraries: true }, translatingTool());

    expect(paths(response)).toEqual(['src/other-branch.ts']);
    expect(response.collections_searched).toEqual(['projects', 'libraries']);
    expect(response.status_reason).toBe(`Original query: Not searched — ${lost}: ${FAILED}`);
  });

  it('is left out in silence when the original found something', async () => {
    qdrant = ({ vector }) => (translated(vector) ? BROKEN : [point('src/a.ts')]);

    const response = await search({ query }, translatingTool());

    expect(paths(response)).toEqual(['src/a.ts']);
    expect(response.status).toBe('ok');
    expect(response.pipeline?.translation).toBe('leg-skipped');
  });

  it('is not searched when the original could read nothing', async () => {
    qdrant = () => BROKEN;

    const response = await search({ query }, translatingTool());

    expect(asked.some(({ vector }) => translated(vector))).toBe(false);
    expect(response.pipeline?.translation).toBe('leg-skipped');
  });
});

describe('a query without vectors', () => {
  it('falls back to text, and says how little that proves', async () => {
    embedText.mockResolvedValue(PROVIDER_DOWN);

    const response = await search({ limit: 5 });

    expect(asked).toMatchObject([{ operation: 'scroll', onBranch: true, limit: 15 }]);
    expect(response).toMatchObject({ results: [], status: 'uncertain' });
    expect(response.status_reason).toBe(
      'provider timed out - using fallback text search ' +
        '(the whole query, literally, in the first 15 chunks of each collection)'
    );
    expect(response.hint).toContain(USE_GREP);
    expect(outcome()).toBe('error');
  });

  it.each([
    { down: 'its provider', lose: () => embedText.mockResolvedValue(PROVIDER_DOWN) },
    { down: 'the daemon', lose: () => embedText.mockRejectedValue(new Error('14 UNAVAILABLE')) },
  ])('still finds the symbol it names, first and once ($down is down)', async ({ lose }) => {
    lose();
    const symbol = point('src/applyRankFusion.ts');
    const elsewhereInTheFile = { ...symbol, id: 'another chunk' };
    qdrant = ({ operation }) =>
      operation === 'points'
        ? [symbol]
        : [point('src/uses-applyRankFusion.ts'), elsewhereInTheFile, symbol];

    const response = await search({ query: 'applyRankFusion' });

    expect(response.results.map(({ id }) => id)).toEqual([
      'src/applyRankFusion.ts',
      'src/uses-applyRankFusion.ts',
    ]);
    expect(response.status).toBe('uncertain');
    expect(response.status_reason).toMatch(/ - using fallback text search \([^)]*\)$/);
    expect(outcome()).toBeUndefined();
  });

  it.each([
    { broken: 'scroll', lost: 'text' },
    { broken: 'points', lost: 'symbol lookup' },
  ])('keeps what it has when the $lost fails as well', async ({ broken, lost }) => {
    embedText.mockResolvedValue(PROVIDER_DOWN);
    qdrant = ({ operation }) => (operation === broken ? BROKEN : [point('src/applyRankFusion.ts')]);

    const response = await search({ query: 'applyRankFusion' });

    expect(paths(response)).toEqual(['src/applyRankFusion.ts']);
    expect(response.collections_searched).toEqual(['projects']);
    expect(response.status_reason?.split('. ')[1]).toBe(
      `Not searched — projects (${lost}): ${FAILED}`
    );
  });

  it('says so even when the daemon gives no reason', async () => {
    embedText.mockResolvedValue({ ...PROVIDER_DOWN, error_message: '' });

    const response = await search();

    expect(response.status_reason).toMatch(/^Embedding generation failed - using fallback/);
  });

  it.each([
    { lost: 'semantic', left: 'sparse' },
    { lost: 'keyword', left: 'dense' },
  ])('goes on with what is left of a hybrid search (lost: $lost)', async ({ lost, left }) => {
    (lost === 'semantic' ? embedText : generateSparseVector).mockResolvedValue(PROVIDER_DOWN);
    qdrant = ({ collection }) => (collection === 'projects' ? [point('src/a.ts')] : []);

    const response = await search({ mode: 'hybrid', includeLibraries: true });

    expect(asked.map(({ leg }) => leg)).toEqual([left, left]);
    expect(paths(response)).toEqual(['src/a.ts']);
    expect(response.status_reason).toBe(
      `Not searched — projects (${lost}), libraries (${lost}): provider timed out`
    );
  });

  it('does not take the half that is left for a miss on this branch', async () => {
    embedText.mockResolvedValue(PROVIDER_DOWN);
    qdrant = ({ onBranch }) => (onBranch ? [] : [point('src/other-branch.ts')]);

    const response = await search({ mode: 'hybrid' });

    expect(asked).toMatchObject([{ leg: 'sparse', onBranch: true }]);
    expect(response.hint).toMatch(/^This search did not complete/);
  });

  it('falls back when the keyword leg that is left has no word to search', async () => {
    embedText.mockResolvedValue(PROVIDER_DOWN);
    generateSparseVector.mockResolvedValue({ success: true, indices_values: {} });

    await search({ mode: 'hybrid' });

    expect(asked.map(({ operation }) => operation)).toEqual(['scroll']);
  });

  it('keeps the semantic leg when the daemon fails on the keyword one', async () => {
    generateSparseVector.mockRejectedValue(new Error('4 DEADLINE_EXCEEDED'));
    qdrant = () => [point('src/a.ts')];

    const response = await search({ mode: 'hybrid' });

    expect(asked.map(({ leg }) => leg)).toEqual(['dense']);
    expect(paths(response)).toEqual(['src/a.ts']);
    expect(response.status_reason).toBe(
      'Not searched — projects (keyword): Daemon unavailable (4 DEADLINE_EXCEEDED)'
    );
  });

  it('names both when the daemon and Qdrant are down', async () => {
    embedText.mockRejectedValue(new Error('14 UNAVAILABLE'));

    const response = await search({}, searchTool(stopped));

    expect(response.collections_searched).toEqual([]);
    expect(response.status_reason).toMatch(
      /^Daemon unavailable \(14 UNAVAILABLE\) - using fallback/
    );
    expect(response.status_reason).toMatch(/Not searched — projects: Qdrant is unreachable/);
  });
});

describe('a search that read everything', () => {
  it('answers ok with its hits, whatever the number of legs', async () => {
    qdrant = ({ operation }) => [point(operation === 'points' ? 'src/symbol.ts' : 'src/a.ts')];

    const response = await search({ query: NAMES_A_SYMBOL, mode: 'hybrid' });

    expect(asked).toHaveLength(3);
    expect(paths(response).sort()).toEqual(['src/a.ts', 'src/symbol.ts']);
    expect(response).toMatchObject({ status: 'ok', collections_searched: ['projects'] });
    expect(response).not.toHaveProperty('status_reason');
    expect(response).not.toHaveProperty('hint');
    expect(outcome()).toBeUndefined();
    expect(logWarn).not.toHaveBeenCalled();
  });

  it('still calls a miss a miss, after the same retry on all branches', async () => {
    const response = await search();

    expect(asked.map(({ onBranch }) => onBranch)).toEqual([true, false]);
    expect(response).toMatchObject({ results: [], status: 'ok' });
    expect(response.collections_searched).toEqual(['projects']);
    expect(response).not.toHaveProperty('status_reason');
    expect(response.hint).toMatch(/^Branch "feature" has 0 files indexed/);
    expect(outcome()).toBeUndefined();
  });

  it('asks only for the code on all branches, and keeps what the libraries said', async () => {
    qdrant = ({ collection, onBranch }) =>
      collection === 'projects' && !onBranch ? [point('src/other-branch.ts')] : [];

    const response = await search({ includeLibraries: true });

    expect(asked.map(({ collection }) => collection).sort()).toEqual([
      'libraries',
      'projects',
      'projects',
    ]);
    expect(paths(response)).toEqual(['src/other-branch.ts']);
    expect(response).toMatchObject({
      status: 'ok',
      collections_searched: ['projects', 'libraries'],
    });
  });

  it.each(['libraries', 'scratchpad'])('has no branch to retry on (%s)', async (collection) => {
    const response = await search({ collection });

    expect(asked).toHaveLength(1);
    expect(response).toMatchObject({ results: [], status: 'ok' });
    expect(response).not.toHaveProperty('hint');
  });

  it('blames the path filters when every hit is outside them', async () => {
    qdrant = () => [point('docs/b.md')];

    const response = await search({ pathGlob: 'src/**', pathExclude: 'docs/**' });

    expect(response).toMatchObject({ results: [], status: 'ok' });
    expect(response.hint).toMatch(/^No matches under .*, but the same query WITHOUT .* has 1 /);
  });

  it('calls a keyword search without a known word a miss', async () => {
    generateSparseVector.mockResolvedValue({ success: true, indices_values: {} });

    const response = await search({ mode: 'keyword' });

    expect(asked).toEqual([]);
    expect(response).toMatchObject({ results: [], status: 'ok' });
  });

  it('takes notes for an answer when notes were asked for', async () => {
    qdrant = () => [point('notes/a.md')];

    const response = await search({ collection: 'scratchpad', pathGlob: 'notes/**' });

    expect(asked).toHaveLength(1);
    expect(paths(response)).toEqual(['notes/a.md']);
    expect(response).not.toHaveProperty('hint');
  });
});

it.each(['vector', 'text'])('finds the symbol of this clone only (by %s)', async (search_by) => {
  if (search_by === 'text') embedText.mockResolvedValue(PROVIDER_DOWN);
  countCloneInstancesByTenantId.mockReturnValue(2);
  getActiveBasePoints.mockReturnValue(['this clone']);
  const inClone = (relative_path: string, base_point: string): unknown => ({
    id: relative_path,
    payload: { relative_path, base_point, tenant_id: 'p', branch: 'feature' },
  });
  qdrant = ({ operation }) =>
    operation === 'points'
      ? [inClone('src/theirs.ts', 'another clone'), inClone('src/mine.ts', 'this clone')]
      : [];

  expect(paths(await search({ query: NAMES_A_SYMBOL }))).toEqual(['src/mine.ts']);
});

describe.each(['vector', 'text'])('the symbol that a query names (by %s)', (search_by) => {
  it.each([
    { filter: { component: 'cli' }, wanted: { component_id: 'cli.args' } },
    { filter: { tag: 'ranking' }, wanted: { concept_tags: ['fusion', 'ranking'] } },
    { filter: { tags: ['ranking', 'cache'] }, wanted: { concept_tags: ['cache'] } },
    { filter: { excludeTests: true }, wanted: { tags: ['typescript'] } },
  ])('obeys $filter', async ({ filter, wanted }) => {
    if (search_by === 'text') embedText.mockResolvedValue(PROVIDER_DOWN);
    const chunk = (relative_path: string, fields: object): unknown => ({
      id: relative_path,
      payload: { relative_path, tenant_id: 'p', branch: 'feature', ...fields },
    });
    const others = { component_id: 'client', concept_tags: ['fusion'], tags: ['test'] };
    qdrant = ({ operation }) =>
      operation === 'points' ? [chunk('src/others.ts', others), chunk('src/a.ts', wanted)] : [];

    const response = await search({ query: NAMES_A_SYMBOL, ...filter });

    expect(paths(response)).toEqual(['src/a.ts']);
  });
});

it.each(['vector', 'text'])('sums up the branches of a hit (by %s)', async (search_by) => {
  if (search_by === 'text') embedText.mockResolvedValue(PROVIDER_DOWN);
  trunk = 'main';
  const others = ['main', 'b', 'c', 'd'];
  qdrant = () => [point('src/a.ts', ['feature', ...others]), point('src/same.ts', others)];

  const { results } = await search();

  expect(results.map(({ metadata: { branch, branch_count } }) => [branch, branch_count])).toEqual([
    [undefined, undefined],
    ['*', 4],
  ]);
});
