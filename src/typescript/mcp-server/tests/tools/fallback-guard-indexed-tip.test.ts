/**
 * The trunk fill-in compares the branch with the trunk tip the index HOLDS
 * (`branch_tips.indexed_tip`, recorded by the daemon's tip follower), not the
 * tip the trunk's ref names after a fetch.
 *
 * A worktree branch tags only what differs from the trunk and reads the rest
 * through the fill-in (2026-12-14: 84% of worktree tags on tecsul were the
 * trunk's own generation). Diffed against a freshly fetched ref, every path
 * the move changed vanished from the branch's reads until the queue had
 * re-indexed the trunk, although the index still served the branch's content.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const changed = vi.fn();
vi.mock('../../src/utils/git-branch-diff.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/git-branch-diff.js')>();
  return { ...actual, getPathsChangedBetween: (...args: unknown[]) => changed(...args) };
});

const { createFallbackGuard } = await import('../../src/tools/fallback-guard.js');

const pathOf = (h: { path: string }) => h.path;

describe('createFallbackGuard and the indexed trunk tip', () => {
  beforeEach(() => {
    changed.mockReset();
    changed.mockResolvedValue(new Set<string>());
  });

  it('pins the diff to the trunk tip the index holds', async () => {
    const getIndexedBranchTip = vi.fn((_wf: string, branch: string) =>
      branch === 'main' ? 'c0ffee1' : null
    );
    const g = createFallbackGuard({
      stateManager: { getPathsTrackedOnBranch: () => new Set<string>(), getIndexedBranchTip },
      watchFolderId: 'wf',
      projectRoot: '/repo',
      branch: 'feat',
      fallbackBranch: 'main',
    });
    const kept = await g?.admit([{ path: '/repo/a.ts' }], pathOf);
    expect(kept).toHaveLength(1);
    expect(changed).toHaveBeenCalledWith('/repo', 'main', 'feat', 'c0ffee1');
    expect(getIndexedBranchTip).toHaveBeenCalledWith('wf', 'main');
  });

  it('uses the ref when nothing is recorded or the lookup fails', async () => {
    const throwing = {
      getPathsTrackedOnBranch: () => new Set<string>(),
      getIndexedBranchTip: () => {
        throw new Error('no branch_tips table');
      },
    };
    for (const stateManager of [{ getPathsTrackedOnBranch: () => new Set<string>() }, throwing]) {
      changed.mockClear();
      const g = createFallbackGuard({
        stateManager,
        watchFolderId: 'wf',
        projectRoot: '/repo',
        branch: 'feat',
        fallbackBranch: 'main',
      });
      await g?.admit([{ path: '/repo/a.ts' }], pathOf);
      expect(changed).toHaveBeenCalledWith('/repo', 'main', 'feat', null);
    }
  });
});
