/**
 * Tests for ProjectDetector: findProjectRoot and getProjectInfo
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ProjectDetector } from '../../src/utils/project-detector.js';
import { SqliteStateManager } from '../../src/clients/sqlite-state-manager.js';

// Create test schema (watch_folders table from daemon)
const TEST_SCHEMA = `
CREATE TABLE IF NOT EXISTS watch_folders (
    watch_id TEXT PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    collection TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    parent_watch_id TEXT,
    submodule_path TEXT,
    git_remote_url TEXT,
    remote_hash TEXT,
    disambiguation_path TEXT,
    is_active INTEGER DEFAULT 0,
    last_activity_at TEXT,
    library_mode TEXT,
    follow_symlinks INTEGER DEFAULT 0,
    enabled INTEGER DEFAULT 1,
    cleanup_on_disable INTEGER DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_scan TEXT
);
`;

describe('ProjectDetector', () => {
  let tempDir: string;
  let dbPath: string;
  let stateManager: SqliteStateManager;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'project-detector-test-'));
    dbPath = join(tempDir, 'state.db');

    // Create database with test schema
    const db = new Database(dbPath);
    db.exec(TEST_SCHEMA);
    db.close();

    stateManager = new SqliteStateManager({ dbPath });
    stateManager.initialize();
  });

  afterEach(() => {
    stateManager.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  /** Write a project row through a separate connection, as the daemon does,
   *  leaving `stateManager` (the MCP server's own connection) open. */
  function daemonRegisters(watchId: string, path: string, tenant: string): void {
    const db = new Database(dbPath);
    db.prepare(
      `INSERT INTO watch_folders
       (watch_id, path, collection, tenant_id, is_active, created_at, updated_at)
       VALUES (?, ?, 'projects', ?, 1, datetime('now'), datetime('now'))`
    ).run(watchId, path, tenant);
    db.close();
  }

  describe('findProjectRoot', () => {
    it('should find project root with .git directory', () => {
      // Create a project with .git
      const projectPath = join(tempDir, 'my-project');
      mkdirSync(projectPath);
      mkdirSync(join(projectPath, '.git'));

      // Create a nested directory
      const nestedPath = join(projectPath, 'src', 'components');
      mkdirSync(nestedPath, { recursive: true });

      const detector = new ProjectDetector({ stateManager });
      const root = detector.findProjectRoot(nestedPath);

      expect(root).toBe(projectPath);
    });

    it('should find project root with package.json', () => {
      const projectPath = join(tempDir, 'node-project');
      mkdirSync(projectPath);
      writeFileSync(join(projectPath, 'package.json'), '{}');

      const nestedPath = join(projectPath, 'src');
      mkdirSync(nestedPath);

      const detector = new ProjectDetector({ stateManager });
      const root = detector.findProjectRoot(nestedPath);

      expect(root).toBe(projectPath);
    });

    it('should find project root with Cargo.toml', () => {
      const projectPath = join(tempDir, 'rust-project');
      mkdirSync(projectPath);
      writeFileSync(join(projectPath, 'Cargo.toml'), '[package]');

      const detector = new ProjectDetector({ stateManager });
      const root = detector.findProjectRoot(projectPath);

      expect(root).toBe(projectPath);
    });

    it('should return null when no project marker found', () => {
      const emptyPath = join(tempDir, 'empty');
      mkdirSync(emptyPath);

      const detector = new ProjectDetector({ stateManager, maxSearchDepth: 2 });
      const root = detector.findProjectRoot(emptyPath);

      expect(root).toBeNull();
    });

    it('should respect maxSearchDepth', () => {
      // Create deep nested directories without markers
      const deepPath = join(tempDir, 'a', 'b', 'c', 'd', 'e');
      mkdirSync(deepPath, { recursive: true });
      mkdirSync(join(tempDir, 'a', '.git'));

      const detector = new ProjectDetector({ stateManager, maxSearchDepth: 2 });
      const root = detector.findProjectRoot(deepPath);

      // Should not find root because it's more than 2 levels up
      expect(root).toBeNull();

      // With higher depth, should find it
      const detector2 = new ProjectDetector({ stateManager, maxSearchDepth: 10 });
      const root2 = detector2.findProjectRoot(deepPath);
      expect(root2).toBe(join(tempDir, 'a'));
    });
  });

  describe('getProjectInfo', () => {
    it('should return project info from database', () => {
      const projectPath = join(tempDir, 'registered-project');
      mkdirSync(projectPath);
      mkdirSync(join(projectPath, '.git'));

      // Register project in database
      const db = new Database(dbPath);
      db.prepare(
        `
        INSERT INTO watch_folders
        (watch_id, path, collection, tenant_id, is_active, created_at, updated_at)
        VALUES ('watch-1', ?, 'projects', 'abc123456789', 1, datetime('now'), datetime('now'))
      `
      ).run(projectPath);
      db.close();

      // Need to reconnect stateManager after database change
      stateManager.close();
      stateManager = new SqliteStateManager({ dbPath });
      stateManager.initialize();

      const detector = new ProjectDetector({ stateManager });
      // Need to run async, using then
      return detector.getProjectInfo(projectPath).then(info => {
        expect(info).not.toBeNull();
        expect(info!.projectId).toBe('abc123456789');
        expect(info!.isActive).toBe(true);
      });
    });

    it('should return null for unregistered project', async () => {
      const projectPath = join(tempDir, 'unregistered-project');
      mkdirSync(projectPath);

      const detector = new ProjectDetector({ stateManager });
      const info = await detector.getProjectInfo(projectPath);

      expect(info).toBeNull();
    });

    // Regression: a miss used to be cached for 5 minutes, so a cwd looked up
    // before its project was registered (store type:"project", the CLI, another
    // session) kept answering "Could not detect the project" afterwards.
    it('finds a project registered after an earlier miss on the same path', async () => {
      const projectPath = join(tempDir, 'registered-later');
      mkdirSync(projectPath);
      const detector = new ProjectDetector({ stateManager });

      expect(await detector.getProjectInfo(projectPath)).toBeNull();

      daemonRegisters('watch-late', projectPath, 'late12345678');

      const info = await detector.getProjectInfo(projectPath);
      expect(info?.projectId).toBe('late12345678');
    });

    it('resolves a subdirectory once its project is registered after a miss', async () => {
      const projectPath = join(tempDir, 'registered-later-sub');
      const subdir = join(projectPath, 'src', 'deep');
      mkdirSync(subdir, { recursive: true });
      const detector = new ProjectDetector({ stateManager });

      expect(await detector.getProjectInfo(subdir)).toBeNull();

      daemonRegisters('watch-late-sub', projectPath, 'latesub12345');

      const info = await detector.getProjectInfo(subdir);
      expect(info?.projectId).toBe('latesub12345');
      expect(info?.projectPath).toBe(projectPath);
    });

    // A remembered miss also short-circuited waitForRegistration: the retry
    // loop was never reached while the miss was fresh.
    it('waitForRegistration reads the database even after an earlier miss', async () => {
      const projectPath = join(tempDir, 'awaited-project');
      mkdirSync(projectPath);
      const detector = new ProjectDetector({ stateManager });

      expect(await detector.getProjectInfo(projectPath)).toBeNull();

      daemonRegisters('watch-awaited', projectPath, 'awaited12345');

      const info = await detector.getProjectInfo(projectPath, true);
      expect(info?.projectId).toBe('awaited12345');
    });

    it('reflects a changed tenant on the next call of the same detector', async () => {
      const projectPath = join(tempDir, 'retenanted-project');
      mkdirSync(projectPath);
      daemonRegisters('watch-2', projectPath, 'first1234567');
      const detector = new ProjectDetector({ stateManager });

      expect((await detector.getProjectInfo(projectPath))?.projectId).toBe('first1234567');

      const db = new Database(dbPath);
      db.prepare(`UPDATE watch_folders SET tenant_id = 'modified1234' WHERE path = ?`).run(
        projectPath
      );
      db.close();

      expect((await detector.getProjectInfo(projectPath))?.projectId).toBe('modified1234');
    });
  });

  describe('getProjectInfo fallbackToSoleProject', () => {
    function register(watchId: string, path: string, tenant: string): void {
      const db = new Database(dbPath);
      db.prepare(
        `INSERT INTO watch_folders
         (watch_id, path, collection, tenant_id, is_active, created_at, updated_at)
         VALUES (?, ?, 'projects', ?, 1, datetime('now'), datetime('now'))`
      ).run(watchId, path, tenant);
      db.close();

      stateManager.close();
      stateManager = new SqliteStateManager({ dbPath });
      stateManager.initialize();
    }

    it('assumes the sole registered project when the path cannot be mapped', async () => {
      register('w1', '/run/desktop/mnt/host/c/Users/x/repo', 'soletenant001');

      const detector = new ProjectDetector({ stateManager });
      const unmapped = join(tempDir, 'cannot-map-this');

      const info = await detector.getProjectInfo(unmapped, false, {
        fallbackToSoleProject: true,
      });

      expect(info).not.toBeNull();
      expect(info!.projectId).toBe('soletenant001');
    });

    it('returns null for an unmapped path without the fallback flag', async () => {
      register('w1', '/run/desktop/mnt/host/c/Users/x/repo', 'soletenant001');

      const detector = new ProjectDetector({ stateManager });
      const unmapped = join(tempDir, 'cannot-map-this');

      const info = await detector.getProjectInfo(unmapped, false);

      expect(info).toBeNull();
    });

    it('does not guess when 2+ projects are registered', async () => {
      register('w1', '/run/desktop/mnt/host/c/Users/x/repo-a', 'tenanta000001');
      register('w2', '/run/desktop/mnt/host/c/Users/x/repo-b', 'tenantb000001');

      const detector = new ProjectDetector({ stateManager });
      const unmapped = join(tempDir, 'cannot-map-this');

      const info = await detector.getProjectInfo(unmapped, false, {
        fallbackToSoleProject: true,
      });

      expect(info).toBeNull();
    });
  });
});
