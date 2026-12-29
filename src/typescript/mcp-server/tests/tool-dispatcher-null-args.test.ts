/**
 * An argument sent as `null` means "not given".
 *
 * Some clients fill in every property of a tool's schema and send `null` for the
 * ones the model left out. The builders test for `undefined`, so a null reached
 * the tools as a value: `scratchpad update` with `title: null` died on
 * `null.trim()`, and `rules add` stored the priority "null".
 */

import { describe, expect, it, vi } from 'vitest';

import type { ServerComponents } from '../src/server-factory.js';
import type { SessionState } from '../src/server-types.js';
import { routeTool } from '../src/tool-dispatcher.js';

const session = {} as SessionState;

/** Every tool records the options it was handed. */
function recordingComponents(): { components: ServerComponents; seen: Record<string, unknown> } {
  const seen: Record<string, unknown> = {};
  const record = (tool: string) =>
    vi.fn((options: unknown) => {
      seen[tool] = options;
      return Promise.resolve({ success: true });
    });
  const components = {
    daemonClient: {
      logSearchEvent: vi.fn().mockResolvedValue(undefined),
      updateSearchEvent: vi.fn().mockResolvedValue(undefined),
    },
    healthMonitor: { augmentSearchResults: (result: unknown) => result },
    searchTool: { search: record('search') },
    grepTool: { grep: record('grep') },
    retrieveTool: { retrieve: record('retrieve') },
    listTool: { list: record('list') },
    rulesTool: { execute: record('rules') },
    scratchpadTool: { execute: record('scratchpad') },
  } as unknown as ServerComponents;
  return { components, seen };
}

/** What `tool` receives for `args`, with and without the null ones. */
async function optionsFor(tool: string, args: Record<string, unknown>): Promise<unknown> {
  const { components, seen } = recordingComponents();
  await routeTool(tool, args, components, session);
  return seen[tool];
}

describe('routeTool — a null argument is an absent one', () => {
  it.each([
    ['scratchpad', { action: 'update', id: 'p', newContent: 'n' }, ['title', 'tags', 'content']],
    ['rules', { action: 'add', label: 'l', content: 'c' }, ['title', 'tags', 'priority', 'scope']],
    ['rules', { action: 'list' }, ['limit', 'cursor', 'summary', 'includeGlobal']],
    ['search', { query: 'q' }, ['limit', 'branch', 'pathGlob', 'exact', 'tags']],
    ['grep', { pattern: 'p' }, ['branch', 'pathGlob', 'maxResults', 'regex', 'countOnly']],
    ['list', {}, ['path', 'pattern', 'limit', 'component', 'includeTests']],
    ['retrieve', { documentId: 'd' }, ['collection', 'limit', 'offset', 'branch', 'filter']],
  ])('%s %j', async (tool, args, absent) => {
    const nulls = Object.fromEntries(absent.map((name) => [name, null]));

    expect(await optionsFor(tool, { ...args, ...nulls })).toEqual(await optionsFor(tool, args));
  });

  it('leaves a null inside an argument to the tool that defines it', async () => {
    expect(await optionsFor('retrieve', { filter: { language: null } })).toMatchObject({
      filter: { language: null },
    });
  });

  it('still reports a required argument that came as null', async () => {
    await expect(optionsFor('rules', { action: null })).rejects.toThrow(/Invalid rules action/);
  });
});
