/**
 * Smoke tests for the HTTP MCP transport.
 *
 * Spins up a real WorkspaceQdrantMcpServer in `http` mode on an ephemeral
 * loopback port, issues a JSON-RPC `initialize` request, and verifies the
 * server returns a valid response with an `Mcp-Session-Id` header. These
 * tests exercise the wiring in `mcp-http-server.ts` end-to-end; they do not
 * mock the SDK transport. A separate mock-based test covers mode resolution.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { request, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AddressInfo } from 'node:net';
import Database from 'better-sqlite3';

import { WorkspaceQdrantMcpServer } from '../src/server.js';
import type { ServerConfig } from '../src/types/index.js';

const { logSearchEvent } = vi.hoisted(() => ({ logSearchEvent: vi.fn() }));

vi.mock('../src/clients/daemon-client.js', () => ({
  DaemonClient: vi.fn().mockImplementation(() => ({
    connect: vi.fn().mockRejectedValue(new Error('Mock: daemon not available')),
    close: vi.fn(),
    isConnected: vi.fn().mockReturnValue(false),
    registerProject: vi.fn().mockResolvedValue({
      created: true,
      project_id: 'mock',
      priority: 'high',
      is_active: true,
      newly_registered: true,
    }),
    deprioritizeProject: vi.fn().mockResolvedValue({
      success: true,
      is_active: false,
      new_priority: 'normal',
    }),
    heartbeat: vi.fn().mockResolvedValue({ acknowledged: true }),
    logSearchEvent: logSearchEvent.mockResolvedValue(undefined),
    updateSearchEvent: vi.fn().mockResolvedValue(undefined),
    updateSearchEventEconomy: vi.fn().mockResolvedValue(undefined),
  })),
}));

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

function createTestConfig(tempDir: string): ServerConfig {
  return {
    database: { path: join(tempDir, 'state.db') },
    qdrant: { url: 'http://localhost:6333', timeout: 5000 },
    daemon: { grpcPort: 50051, queuePollIntervalMs: 1000, queueBatchSize: 10 },
    watching: { patterns: ['*.ts'], ignorePatterns: ['node_modules/*'] },
    collections: { rulesCollectionName: 'rules' },
    environment: {},
  };
}

const TEST_TOKEN = 'a'.repeat(32);

interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/** POST through `node:http` so the test sees the response framing headers
 *  (`content-length` / `transfer-encoding`) exactly as they went on the wire. */
function postRaw(
  port: number,
  path: string,
  payload: unknown,
  extraHeaders: Record<string, string> = {}
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${TEST_TOKEN}`,
          ...extraHeaders,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        );
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    req.end(JSON.stringify(payload));
  });
}

describe('MCP HTTP transport', () => {
  let tempDir: string;
  let config: ServerConfig;
  let server: WorkspaceQdrantMcpServer | null = null;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'mcp-http-'));
    const db = new Database(join(tempDir, 'state.db'));
    db.exec(TEST_SCHEMA);
    db.close();
    config = createTestConfig(tempDir);
  });

  afterEach(async () => {
    if (server) {
      await server.stop();
      server = null;
    }
    rmSync(tempDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it('should start, respond to initialize, and stop cleanly', async () => {
    server = new WorkspaceQdrantMcpServer({
      config,
      mode: 'http',
      http: { host: '127.0.0.1', port: 0, path: '/mcp' },
      auth: { token: TEST_TOKEN, rateLimitPerMin: 1000, corsOrigins: [] },
    });
    await server.start();
    expect(server.getMode()).toBe('http');

    // Grab the ephemeral port assigned by the kernel.
    const httpServer = (
      server as unknown as {
        httpHandle: { httpServer: { address(): AddressInfo | string | null } };
      }
    ).httpHandle.httpServer;
    const addr = httpServer.address() as AddressInfo;
    expect(addr).toBeTruthy();
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // healthz reachable without auth
    const healthRes = await fetch(`${baseUrl}/healthz`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.text()).toBe('ok');

    // Missing bearer → 401
    const unauthedRes = await fetch(`${baseUrl}/mcp`, { method: 'POST' });
    expect(unauthedRes.status).toBe(401);

    // JSON-RPC initialize on /mcp with valid bearer
    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${TEST_TOKEN}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '0.0.0' },
        },
      }),
    });

    expect(initRes.status).toBe(200);
    expect(initRes.headers.get('mcp-session-id')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    );
  });

  // A Windows-side HTTP interceptor (observed: Norton) rewrites responses on a
  // path ending in `/mcp` that carry `Content-Length` — it strips the header and
  // declares `Transfer-Encoding: chunked` without re-framing the body, so every
  // Windows MCP client hangs. Responses already sent chunked pass intact.
  it('should frame every MCP response as chunked, never with Content-Length', async () => {
    server = new WorkspaceQdrantMcpServer({
      config,
      mode: 'http',
      http: { host: '127.0.0.1', port: 0, path: '/mcp' },
      auth: { token: TEST_TOKEN, rateLimitPerMin: 1000, corsOrigins: [] },
    });
    await server.start();

    const httpServer = (
      server as unknown as {
        httpHandle: { httpServer: { address(): AddressInfo | string | null } };
      }
    ).httpHandle.httpServer;
    const { port } = httpServer.address() as AddressInfo;

    const init = await postRaw(port, '/mcp', {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '0.0.0' },
      },
    });
    const sessionId = init.headers['mcp-session-id'] as string;
    const session = { 'Mcp-Session-Id': sessionId, 'Mcp-Protocol-Version': '2025-06-18' };

    const initialized = await postRaw(
      port,
      '/mcp',
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      session
    );
    const toolsList = await postRaw(
      port,
      '/mcp',
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      session
    );

    expect([init.status, initialized.status, toolsList.status]).toEqual([200, 202, 200]);
    for (const res of [init, initialized, toolsList]) {
      expect(res.headers['content-length']).toBeUndefined();
      expect(res.headers['transfer-encoding']).toBe('chunked');
    }
    // The chunked bodies still decode to the complete JSON-RPC replies.
    expect(init.body).toContain('"protocolVersion":"2025-06-18"');
    expect(toolsList.body).toContain('"tools":[');
  });

  it('should record in telemetry the client that named itself on initialize', async () => {
    server = new WorkspaceQdrantMcpServer({
      config,
      mode: 'http',
      http: { host: '127.0.0.1', port: 0, path: '/mcp' },
      auth: { token: TEST_TOKEN, rateLimitPerMin: 1000, corsOrigins: [] },
    });
    await server.start();

    const httpServer = (
      server as unknown as {
        httpHandle: { httpServer: { address(): AddressInfo | string | null } };
      }
    ).httpHandle.httpServer;
    const { port } = httpServer.address() as AddressInfo;

    // Two sessions of one server: each call carries its own session's name.
    for (const name of ['client-a', 'client-b']) {
      const init = await postRaw(port, '/mcp', {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name, version: '0.0.0' },
        },
      });
      const session = {
        'Mcp-Session-Id': init.headers['mcp-session-id'] as string,
        'Mcp-Protocol-Version': '2025-06-18',
      };
      await postRaw(port, '/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' }, session);
      // `cwd` makes the handler rebind the request context on the way in.
      const call = {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'help', arguments: { topic: 'exact', cwd: '/repo' } },
      };
      expect((await postRaw(port, '/mcp', call, session)).status).toBe(200);
    }

    const events = logSearchEvent.mock.calls.map(([event]) => event as Record<string, string>);
    const calls = events.filter((event) => event['op'] === 'help');
    expect(calls.map((event) => JSON.parse(event['filters'] ?? '{}'))).toEqual([
      { client: 'client-a' },
      { client: 'client-b' },
    ]);
  });

  it('should return 404 for unknown paths (authed)', async () => {
    server = new WorkspaceQdrantMcpServer({
      config,
      mode: 'http',
      http: { host: '127.0.0.1', port: 0, path: '/mcp' },
      auth: { token: TEST_TOKEN, rateLimitPerMin: 1000, corsOrigins: [] },
    });
    await server.start();

    const httpServer = (
      server as unknown as {
        httpHandle: { httpServer: { address(): AddressInfo | string | null } };
      }
    ).httpHandle.httpServer;
    const addr = httpServer.address() as AddressInfo;

    const res = await fetch(`http://127.0.0.1:${addr.port}/nonexistent`, {
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    expect(res.status).toBe(404);
  });

  it('should honour a custom path', async () => {
    server = new WorkspaceQdrantMcpServer({
      config,
      mode: 'http',
      http: { host: '127.0.0.1', port: 0, path: '/rpc/mcp' },
      auth: { token: TEST_TOKEN, rateLimitPerMin: 1000, corsOrigins: [] },
    });
    await server.start();

    const httpServer = (
      server as unknown as {
        httpHandle: { httpServer: { address(): AddressInfo | string | null } };
      }
    ).httpHandle.httpServer;
    const addr = httpServer.address() as AddressInfo;

    // Default /mcp path must 404 when custom path is configured.
    const wrongRes = await fetch(`http://127.0.0.1:${addr.port}/mcp`, {
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    expect(wrongRes.status).toBe(404);
  });

  it('should refuse to start HTTP mode without a token', async () => {
    server = new WorkspaceQdrantMcpServer({
      config,
      mode: 'http',
      http: { host: '127.0.0.1', port: 0, path: '/mcp' },
      auth: { token: null, rateLimitPerMin: 100, corsOrigins: [] },
    });
    await expect(server.start()).rejects.toThrow(/MCP_HTTP_TOKEN is required/);
    server = null; // start failed — don't attempt stop in afterEach
  });

  it('should reject an invalid bearer token', async () => {
    server = new WorkspaceQdrantMcpServer({
      config,
      mode: 'http',
      http: { host: '127.0.0.1', port: 0, path: '/mcp' },
      auth: { token: TEST_TOKEN, rateLimitPerMin: 1000, corsOrigins: [] },
    });
    await server.start();

    const httpServer = (
      server as unknown as {
        httpHandle: { httpServer: { address(): AddressInfo | string | null } };
      }
    ).httpHandle.httpServer;
    const addr = httpServer.address() as AddressInfo;

    const res = await fetch(`http://127.0.0.1:${addr.port}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer wrong-token',
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('Bearer');
  });

  it('should enforce rate limit per IP', async () => {
    server = new WorkspaceQdrantMcpServer({
      config,
      mode: 'http',
      http: { host: '127.0.0.1', port: 0, path: '/mcp' },
      auth: { token: TEST_TOKEN, rateLimitPerMin: 3, corsOrigins: [] },
    });
    await server.start();

    const httpServer = (
      server as unknown as {
        httpHandle: { httpServer: { address(): AddressInfo | string | null } };
      }
    ).httpHandle.httpServer;
    const addr = httpServer.address() as AddressInfo;

    const base = `http://127.0.0.1:${addr.port}/mcp`;
    const headers = {
      Authorization: `Bearer ${TEST_TOKEN}`,
      'Content-Type': 'application/json',
    };

    for (let i = 0; i < 3; i++) {
      await fetch(base, { method: 'POST', headers, body: '{}' });
    }
    const limited = await fetch(base, { method: 'POST', headers, body: '{}' });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('60');
  });

  it('should answer CORS preflight for allowed origin', async () => {
    server = new WorkspaceQdrantMcpServer({
      config,
      mode: 'http',
      http: { host: '127.0.0.1', port: 0, path: '/mcp' },
      auth: {
        token: TEST_TOKEN,
        rateLimitPerMin: 1000,
        corsOrigins: ['https://app.example'],
      },
    });
    await server.start();

    const httpServer = (
      server as unknown as {
        httpHandle: { httpServer: { address(): AddressInfo | string | null } };
      }
    ).httpHandle.httpServer;
    const addr = httpServer.address() as AddressInfo;

    const res = await fetch(`http://127.0.0.1:${addr.port}/mcp`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://app.example',
        'Access-Control-Request-Method': 'POST',
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('https://app.example');
    expect(res.headers.get('access-control-allow-methods')).toContain('POST');
  });
});
