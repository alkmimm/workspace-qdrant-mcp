/**
 * What `search_events.filters` records: the client that made the call and what
 * the call narrowed by.
 *
 * `actor` stays 'claude' for every agent client (its CHECK and the dashboards
 * need that), so without `client` two agent products are one line in every
 * report. And a zero-result read could not be explained afterwards: `grep`
 * recorded only its branch, not the glob or the regex flag that emptied it.
 */

import { describe, it, expect, vi } from 'vitest';

import { logSearchEvent } from '../../src/clients/search-event-queries.js';
import type { SearchEventFilters } from '../../src/clients/search-event-queries.js';
import type { DaemonClient } from '../../src/clients/daemon-client.js';
import type { SqliteStateManager } from '../../src/clients/sqlite-state-manager.js';
import { GrepTool } from '../../src/tools/grep.js';
import { ListFilesTool } from '../../src/tools/list-files/index.js';
import { RetrieveTool } from '../../src/tools/retrieve.js';
import { searchExact } from '../../src/tools/search-exact.js';
import { logSearchEventPre } from '../../src/tools/search-helpers.js';
import { currentMcpClient, runAsMcpClient } from '../../src/utils/mcp-client.js';
import type { ProjectDetector } from '../../src/utils/project-detector.js';
import { getRequestContext } from '../../src/utils/request-context.js';

type Row = Record<string, unknown>;

/** A daemon that records each insert; every other RPC resolves to nothing. */
function recordingDaemon(rpcs: Record<string, unknown> = {}): {
  daemon: DaemonClient;
  rows: Row[];
} {
  const rows: Row[] = [];
  const target: Record<string, unknown> = {
    logSearchEvent: (row: Row) => {
      rows.push(row);
      return Promise.resolve();
    },
    ...rpcs,
  };
  const daemon = new Proxy(target, {
    get: (t, prop) => {
      if (typeof prop === 'symbol' || prop === 'then') return undefined;
      return t[prop] ?? (() => Promise.resolve(undefined));
    },
  }) as unknown as DaemonClient;
  return { daemon, rows };
}

/** A state manager that writes events the way the real one does. */
function stateManagerOver(daemon: DaemonClient, methods: Record<string, unknown> = {}) {
  return {
    logSearchEvent: (event: Parameters<typeof logSearchEvent>[1]) => logSearchEvent(daemon, event),
    updateSearchEvent: vi.fn(),
    updateSearchEventEconomy: vi.fn(),
    ...methods,
  } as unknown as SqliteStateManager;
}

const filtersOf = (row: Row | undefined): unknown =>
  row?.['filters'] === undefined ? undefined : JSON.parse(row['filters'] as string);

function logged(filters?: SearchEventFilters, client?: string): Row | undefined {
  const { daemon, rows } = recordingDaemon();
  runAsMcpClient(client, () =>
    logSearchEvent(daemon, { id: 'e', actor: 'claude', tool: 'mcp_qdrant', op: 'grep', filters })
  );
  return rows[0];
}

describe('search_events.filters — the client', () => {
  it('adds the client next to the filters the tool recorded, and leaves actor alone', () => {
    const row = logged({ branch: 'main' }, 'codex-mcp-client');

    expect(filtersOf(row)).toEqual({ branch: 'main', client: 'codex-mcp-client' });
    expect(row?.['actor']).toBe('claude');
  });

  it('records the client for an op that has no filters of its own', () => {
    expect(filtersOf(logged(undefined, 'claude-code'))).toEqual({ client: 'claude-code' });
  });

  it('writes no client when none is known, and no filters at all when there is nothing to say', () => {
    expect(filtersOf(logged({ branch: 'main' }))).toEqual({ branch: 'main' });
    expect(filtersOf(logged({ branch: 'main' }, '   '))).toEqual({ branch: 'main' });
    expect(logged({ branch: undefined })).not.toHaveProperty('filters');
  });

  it('bounds client-supplied text', () => {
    const filters = filtersOf(logged({ path_glob: 'g'.repeat(5000) }, 'c'.repeat(5000))) as Row;

    expect(filters['client']).toHaveLength(64);
    expect(filters['path_glob']).toHaveLength(200);
  });

  it('never cuts an emoji in half', () => {
    const filters = filtersOf(
      logged({ path_glob: `${'g'.repeat(199)}🚀` }, `${'c'.repeat(63)}🚀`)
    ) as Row;

    expect(filters['client']).toBe('c'.repeat(63));
    expect(filters['path_glob']).toBe('g'.repeat(199));
  });

  it('keeps concurrent calls from different clients apart', async () => {
    const seen = await Promise.all(
      ['a', 'b'].map((name) =>
        runAsMcpClient(name, async () => {
          await new Promise((resolve) => setTimeout(resolve, 1));
          return currentMcpClient();
        })
      )
    );
    expect(seen).toEqual(['a', 'b']);
  });

  it('does not bind a request context, whose absence means stdio', () => {
    runAsMcpClient('claude-code', () => {
      expect(currentMcpClient()).toBe('claude-code');
      expect(getRequestContext()).toBeUndefined();
    });
  });
});

describe('search_events.filters — what each read narrowed by', () => {
  const noMatches = { textSearch: vi.fn().mockResolvedValue({ matches: [], total_matches: 0 }) };

  it('grep records the flags and globs that can empty a result', async () => {
    const { daemon, rows } = recordingDaemon(noMatches);
    await new GrepTool(daemon, {} as ProjectDetector).grep({
      pattern: 'a|b',
      scope: 'all',
      regex: true,
      caseSensitive: false,
      pathGlob: 'src/**',
      pathExclude: 'vendor/**',
    });

    expect(filtersOf(rows[0])).toEqual({
      scope: 'all',
      regex: true,
      case_sensitive: false,
      path_glob: 'src/**',
      path_exclude: 'vendor/**',
    });
  });

  it('grep records nothing it was not asked for', async () => {
    const { daemon, rows } = recordingDaemon(noMatches);
    await new GrepTool(daemon, {} as ProjectDetector).grep({ pattern: 'a', scope: 'all' });

    expect(filtersOf(rows[0])).toEqual({ scope: 'all' });
  });

  it('grep and retrieve never cut an emoji of the query they record in half', async () => {
    const { daemon, rows } = recordingDaemon(noMatches);
    const detector = {} as ProjectDetector;
    await new GrepTool(daemon, detector).grep({ pattern: `${'p'.repeat(499)}🚀`, scope: 'all' });
    // A refused call records its filter without reaching Qdrant.
    await new RetrieveTool({ qdrantUrl: 'http://localhost:6333' }, detector, daemon).retrieve({
      filter: { k: `${'f'.repeat(493)}🚀` },
      unknownArgs: ['x'],
    });

    expect(rows.map((row) => row['query_text'])).toEqual([
      'p'.repeat(499),
      `{"k":"${'f'.repeat(493)}`,
    ]);
  });

  it('exact search records its path filters', async () => {
    const { daemon, rows } = recordingDaemon(noMatches);
    await searchExact(
      { scroll: vi.fn().mockResolvedValue({ points: [] }) } as never,
      daemon,
      stateManagerOver(daemon, { getProjectById: vi.fn().mockReturnValue({ data: null }) }),
      { getProjectInfo: vi.fn().mockResolvedValue(null) } as unknown as ProjectDetector,
      { query: 'q', scope: 'all', pathGlob: 'src/**', pathExclude: 'vendor/**' }
    );

    expect(filtersOf(rows[0])).toEqual({
      scope: 'all',
      path_glob: 'src/**',
      path_exclude: 'vendor/**',
    });
  });

  it('semantic search records its path and test filters with the ones it already had', () => {
    const { daemon, rows } = recordingDaemon();
    logSearchEventPre(stateManagerOver(daemon), 'e', 'p', 'q', 10, {
      collection: undefined,
      scope: 'project',
      branch: 'main',
      fileType: 'code',
      libraryName: undefined,
      tag: undefined,
      pathGlob: 'src/**',
      pathExclude: 'vendor/**',
      excludeTests: true,
    });

    expect(filtersOf(rows[0])).toEqual({
      branch: 'main',
      file_type: 'code',
      path_glob: 'src/**',
      path_exclude: 'vendor/**',
      exclude_tests: true,
    });
  });

  it('list records the pattern and the other narrowing filters', async () => {
    const { daemon, rows } = recordingDaemon();
    const stateManager = stateManagerOver(daemon, {
      getWatchFolderIdByTenantId: vi.fn().mockReturnValue('watch-1'),
      getProjectById: vi.fn().mockReturnValue({ data: { project_path: '/proj' } }),
      getBaseBranch: vi.fn().mockReturnValue(null),
      listTrackedFiles: vi.fn().mockReturnValue({ status: 'ok', data: [] }),
      countTrackedFiles: vi.fn().mockReturnValue(0),
      listSubmodules: vi.fn().mockReturnValue({ data: [] }),
      listProjectComponents: vi.fn().mockReturnValue({ status: 'ok', data: [] }),
    });
    const detector = {
      getProjectInfo: vi.fn().mockResolvedValue({ projectId: 'p', projectPath: '/proj' }),
    } as unknown as ProjectDetector;

    await new ListFilesTool(stateManager, detector).list({
      branch: 'main',
      pattern: 'migrations/*.sql',
      extension: 'sql',
      includeTests: false,
    });

    expect(filtersOf(rows[0])).toEqual({
      branch: 'main',
      pattern: 'migrations/*.sql',
      extension: 'sql',
      include_tests: false,
    });
  });
});
