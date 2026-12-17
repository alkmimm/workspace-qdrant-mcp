/**
 * Every place that installs or configures `mcp-remote` must require a release
 * that survives a restart of this server.
 *
 * `mcp-remote` 0.1.38 keeps the session id the restarted server no longer
 * knows, gets `404 Session not found`, writes it to its own log and never
 * answers the client: each call then hangs until the client's own timeout.
 * The minimum lives in `src/constants/mcp-public-config.json`.
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { dispatchAdminApi } from '../../src/admin/routes.js';
import type { AdminDeps } from '../../src/admin/routes.js';
import mcpPublicConfig from '../../src/constants/mcp-public-config.json' with { type: 'json' };

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
const MIN_VERSION = mcpPublicConfig.mcpRemote.min_version;
const PINNED = `mcp-remote@${MIN_VERSION}`;

describe('mcp-remote minimum version', () => {
  it('is a plain x.y.z version, which both installers can compare', () => {
    expect(MIN_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it.each([
    'README.md',
    'docs/quick-start.md',
    'docs/fork-kit/02-clientes-claude-codex.md',
    'Makefile.win',
  ])('%s tells the reader to use it', (rel) => {
    const text = readFileSync(resolve(REPO_ROOT, rel), 'utf8');
    expect(text).toContain(PINNED);
    // No copy-pastable line may pull whatever version happens to be installed.
    expect(text).not.toMatch(/npm install -g mcp-remote(?!@)/);
    expect(text).not.toMatch(/"mcp-remote"/);
  });

  it('the admin UI snippet pins it', async () => {
    let body = '';
    const res = {
      writeHead: () => res,
      end: (payload?: string) => {
        body = payload ?? '';
        return res;
      },
    };
    const path = '/admin/api/config/clients';
    await dispatchAdminApi(
      { method: 'GET', url: path } as IncomingMessage,
      res as unknown as ServerResponse,
      path,
      {} as AdminDeps
    );
    const config = JSON.parse(body).claudeDesktop.mcp_remote;
    const { args } = (typeof config === 'string' ? JSON.parse(config) : config).mcpServers[
      'workspace-qdrant'
    ];
    expect(args[0]).toBe(PINNED);
  });

  it('gen-mcp-config.ps1 reads it from the JSON', () => {
    const script = readFileSync(resolve(REPO_ROOT, 'scripts/windows/gen-mcp-config.ps1'), 'utf8');
    expect(script).toContain('$mcpPublicConfig.mcpRemote.min_version');
    expect(script).not.toMatch(/npm install -g mcp-remote(?!@)/);
  });
});

const hasPython = spawnSync('python3', ['--version']).status === 0;

describe.skipIf(!hasPython)('register-mcp-client.py --transport mcp-remote', () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'wqm-mcp-remote-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** Lay out a fake install and dry-run the installer against it. */
  function register(name: string, version?: string) {
    const pkg = join(dir, name);
    mkdirSync(join(pkg, 'dist'), { recursive: true });
    writeFileSync(join(pkg, 'dist', 'proxy.js'), '');
    if (version) writeFileSync(join(pkg, 'package.json'), JSON.stringify({ version }));
    const run = spawnSync(
      'python3',
      [
        resolve(REPO_ROOT, 'scripts/register-mcp-client.py'),
        ...['--transport', 'mcp-remote', '--dry-run'],
        ...['--mcp-remote-proxy', join(pkg, 'dist', 'proxy.js')],
        ...['--config', join(dir, 'client.json')],
      ],
      { encoding: 'utf8' }
    );
    return { status: run.status, output: run.stdout + run.stderr };
  }

  it('refuses the release that hangs, and says how to update', () => {
    const { status, output } = register('old', '0.1.38');
    expect(status).toBe(1);
    expect(output).toContain('0.1.38 is too old');
    expect(output).toContain(`npm install -g ${PINNED}`);
  });

  it.each([MIN_VERSION, '0.18.10', '0.100.0', '1.0.0-beta.1'])('accepts %s', (version) => {
    const { status, output } = register(`ok-${version}`, version);
    expect(output).toContain('[dry-run] add: workspace-qdrant');
    expect(status).toBe(0);
  });

  it('warns but goes on when the version cannot be read', () => {
    const { status, output } = register('unknown');
    expect(output).toContain('could not read the mcp-remote version');
    expect(status).toBe(0);
  });
});
