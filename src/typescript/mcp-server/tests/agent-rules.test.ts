import { afterEach, describe, expect, it, vi } from 'vitest';

import { fetchRules, formatRulesForPrompt, type Rule } from '../src/agent-rules.js';
import { RulesTool } from '../src/tools/rules.js';
import { DEFAULT_CONFIG } from '../src/types/generated-defaults.js';

describe('agent rules loading', () => {
  afterEach(() => vi.restoreAllMocks());

  it('warns when the rules could not be read', async () => {
    const message = 'Failed to list rules: Qdrant is unreachable (connect ECONNREFUSED)';
    vi.spyOn(RulesTool.prototype, 'execute').mockResolvedValue({
      success: false,
      action: 'list',
      message,
    });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const config = { ...DEFAULT_CONFIG, database: { path: '/nonexistent/state.db' } };
    const rules = await fetchRules('p', config);

    expect(rules).toEqual([]);
    expect(warn.mock.calls.map(([line]) => line as string)).toEqual([
      expect.stringMatching(/WARNING: the global rules .*Qdrant is unreachable/),
      expect.stringMatching(/WARNING: the project p rules .*Qdrant is unreachable/),
    ]);
  });
});

describe('agent rules prompt formatting', () => {
  it('includes global rules before project rules in the injected prompt', () => {
    const rules: Rule[] = [
      {
        id: 'global-1',
        scope: 'global',
        content: 'Always search before answering.',
        title: 'Global rule',
        priority: 100,
      },
      {
        id: 'project-1',
        scope: 'project',
        content: 'Use cargo test for Rust changes.',
        title: 'Project rule',
        priority: 50,
      },
    ];

    const prompt = formatRulesForPrompt(rules);

    expect(prompt).toContain('# Behavioral Rules');
    expect(prompt).toContain('## Global Rules');
    expect(prompt).toContain('Always search before answering.');
    expect(prompt).toContain('## Project-Specific Rules');
    expect(prompt).toContain('Use cargo test for Rust changes.');
    expect(prompt.indexOf('## Global Rules')).toBeLessThan(
      prompt.indexOf('## Project-Specific Rules')
    );
  });
});
