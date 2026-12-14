/**
 * Per-branch views of tracked_files: which paths a branch holds (the index half
 * of the fallback guard) and how many distinct files each branch has (the
 * coverage report).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database, { type Database as DatabaseType } from 'better-sqlite3';

import {
  getIndexedBranchTip,
  getPathsTrackedOnBranch,
  getTrackedFileCountsByBranch,
  getTrackedPathsOnBranch,
  getTrunkOverlapByBranch,
} from '../../src/clients/tracked-files-queries/index.js';

let db: DatabaseType;

function seed(path: string, branches: string[], hash: string, watch = 'wf'): void {
  db.prepare(
    'INSERT INTO tracked_files (watch_folder_id, relative_path, branches, file_hash) VALUES (?, ?, ?, ?)'
  ).run(watch, path, JSON.stringify(branches), hash);
}

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(`CREATE TABLE tracked_files (
    file_id INTEGER PRIMARY KEY AUTOINCREMENT,
    watch_folder_id TEXT NOT NULL,
    relative_path TEXT,
    branches TEXT NOT NULL DEFAULT '[]',
    file_hash TEXT NOT NULL
  )`);
  // Two generations of page.tsx; a shared util; a branch-only file; another tenant.
  seed('app/page.tsx', ['develop'], 'h1');
  seed('app/page.tsx', ['feat'], 'h2');
  seed('app/util.ts', ['develop', 'feat'], 'h3');
  seed('src/new.ts', ['feat'], 'h4');
  seed('app/page.tsx', ['feat'], 'h9', 'other-wf');
});

afterEach(() => db.close());

describe('getPathsTrackedOnBranch', () => {
  it('answers which candidate paths the branch holds, any generation', () => {
    const held = getPathsTrackedOnBranch(db, 'wf', 'feat', [
      'app/page.tsx',
      'app/util.ts',
      'app/gone.ts',
    ]);
    expect([...held].sort()).toEqual(['app/page.tsx', 'app/util.ts']);
  });

  it('is scoped to the watch folder', () => {
    expect(getPathsTrackedOnBranch(db, 'other-wf', 'develop', ['app/page.tsx']).size).toBe(0);
  });

  it('chunks long candidate lists under the bound-parameter limit', () => {
    const many = Array.from({ length: 1500 }, (_, i) => `f${i}.ts`).concat(['src/new.ts']);
    expect([...getPathsTrackedOnBranch(db, 'wf', 'feat', many)]).toEqual(['src/new.ts']);
  });

  it('is empty (not a throw) without a database', () => {
    expect(getPathsTrackedOnBranch(null, 'wf', 'feat', ['a']).size).toBe(0);
  });
});

describe('getTrackedFileCountsByBranch', () => {
  it('counts distinct paths per branch, largest first', () => {
    expect(getTrackedFileCountsByBranch(db, 'wf')).toEqual([
      { branch: 'feat', files: 3 },
      { branch: 'develop', files: 2 },
    ]);
  });
});

describe('the trunk as the index holds it', () => {
  it('reads the indexed tip the daemon recorded, null when none or no table', () => {
    expect(getIndexedBranchTip(db, 'wf', 'develop')).toBeNull(); // no branch_tips yet
    db.exec(`CREATE TABLE branch_tips (
      watch_folder_id TEXT NOT NULL, branch TEXT NOT NULL,
      enqueued_tip TEXT, indexed_tip TEXT, updated_at TEXT NOT NULL,
      PRIMARY KEY (watch_folder_id, branch))`);
    db.prepare(
      "INSERT INTO branch_tips VALUES ('wf', 'develop', 'c2', 'c1', 't'), ('wf', 'feat', 'c9', NULL, 't')"
    ).run();
    expect(getIndexedBranchTip(db, 'wf', 'develop')).toBe('c1');
    expect(getIndexedBranchTip(db, 'wf', 'feat')).toBeNull(); // enqueued, not yet indexed
    expect(getIndexedBranchTip(db, 'other-wf', 'develop')).toBeNull();
    expect(getIndexedBranchTip(null, 'wf', 'develop')).toBeNull();
  });

  it('lists a branch\'s paths and counts what each branch shares with the trunk', () => {
    expect([...getTrackedPathsOnBranch(db, 'wf', 'develop')].sort()).toEqual([
      'app/page.tsx',
      'app/util.ts',
    ]);
    const overlap = getTrunkOverlapByBranch(db, 'wf', 'develop');
    // feat holds its own page.tsx and the shared util.ts: both trunk paths.
    expect(overlap.get('feat')).toBe(2);
    expect(overlap.get('develop')).toBe(2);
    expect(getTrunkOverlapByBranch(null, 'wf', 'develop').size).toBe(0);
  });
});
