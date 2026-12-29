/**
 * Tests for RulesTool - identical content and queue integration
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { RulesTool } from '../../src/tools/rules.js';
import type { DaemonClient } from '../../src/clients/daemon-client.js';
import type { SqliteStateManager } from '../../src/clients/sqlite-state-manager.js';
import type { ProjectDetector } from '../../src/utils/project-detector.js';

// Mock the Qdrant client
vi.mock('@qdrant/js-client-rest', () => ({
  QdrantClient: vi.fn().mockImplementation(() => ({
    scroll: vi.fn().mockResolvedValue({ points: [] }),
  })),
}));

function createMockDaemonClient(): DaemonClient {
  return {
    isConnected: vi.fn().mockReturnValue(true),
    ingestText: vi
      .fn()
      .mockResolvedValue({ success: true, document_id: 'new-rule-id', chunks_created: 1 }),
    embedText: vi.fn(),
    generateSparseVector: vi.fn(),
    connect: vi.fn(),
    close: vi.fn(),
    getConnectionState: vi.fn(),
    healthCheck: vi.fn(),
    getStatus: vi.fn(),
    getMetrics: vi.fn(),
    notifyServerStatus: vi.fn(),
    registerProject: vi.fn(),
    deprioritizeProject: vi.fn(),
    heartbeat: vi.fn(),
  } as unknown as DaemonClient;
}

function createMockStateManager(): SqliteStateManager {
  return {
    initialize: vi.fn().mockReturnValue({ status: 'ok' }),
    close: vi.fn(),
    enqueueUnified: vi.fn().mockResolvedValue({
      status: 'ok',
      data: { queueId: 'queued-rule-id', isNew: true, idempotencyKey: 'test-key' },
    }),
    upsertRulesMirror: vi.fn(),
    deleteRulesMirror: vi.fn(),
    listRulesMirror: vi.fn().mockReturnValue([]),
  } as unknown as SqliteStateManager;
}

function createMockProjectDetector(): ProjectDetector {
  return {
    findProjectRoot: vi.fn().mockReturnValue('/test/project'),
    getProjectInfo: vi.fn().mockResolvedValue({
      projectId: 'test-project-123',
      projectPath: '/test/project',
      name: 'test-project',
    }),
  } as unknown as ProjectDetector;
}

describe('RulesTool identical content', () => {
  let mockDaemonClient: DaemonClient;
  let mockStateManager: SqliteStateManager;
  let mockProjectDetector: ProjectDetector;

  beforeEach(() => {
    vi.clearAllMocks();
    mockDaemonClient = createMockDaemonClient();
    mockStateManager = createMockStateManager();
    mockProjectDetector = createMockProjectDetector();
  });

  it('is idempotent by content: re-adding identical content is a success no-op (no new row)', async () => {
    // The exact-content check scrolls and finds a byte-identical rule (after
    // trimming) in the same scope, regardless of label.
    const QdrantMock = await import('@qdrant/js-client-rest');
    vi.mocked(QdrantMock.QdrantClient).mockImplementationOnce(
      () =>
        ({
          scroll: vi.fn().mockResolvedValue({
            points: [
              {
                id: 'existing-1',
                payload: { content: 'Always write tests', scope: 'global', label: 'tdd' },
              },
            ],
          }),
        }) as unknown as ReturnType<typeof QdrantMock.QdrantClient>
    );

    const rulesTool = new RulesTool(
      { qdrantUrl: 'http://localhost:6333' },
      mockDaemonClient,
      mockStateManager,
      mockProjectDetector
    );

    const result = await rulesTool.execute({
      action: 'add',
      label: 'tdd-again', // different label …
      content: '  Always write tests  ', // … same content (extra whitespace trims to match)
      scope: 'global',
    });

    expect(result.success).toBe(true);
    expect(result.message).toContain('no-op');
    // Reports the existing rule's label, and creates nothing new.
    expect(result.label).toBe('tdd');
    expect(mockDaemonClient.ingestText).not.toHaveBeenCalled();
    // Exact match short-circuits before the comparison by meaning.
    expect(mockDaemonClient.embedText).not.toHaveBeenCalled();
  });
});

describe('RulesTool queue integration', () => {
  it('should call enqueueUnified with correct parameters', async () => {
    const mockDaemonClient = createMockDaemonClient();
    const mockStateManager = createMockStateManager();
    const mockProjectDetector = createMockProjectDetector();

    // Make daemon fail to trigger queue fallback
    vi.mocked(mockDaemonClient.ingestText).mockRejectedValue(
      Object.assign(new Error('connect ECONNREFUSED'), { code: 'UNAVAILABLE' })
    );

    const rulesTool = new RulesTool(
      { qdrantUrl: 'http://localhost:6333' },
      mockDaemonClient,
      mockStateManager,
      mockProjectDetector
    );

    await rulesTool.execute({
      action: 'add',
      label: 'test-rule',
      content: 'Test rule',
      scope: 'project',
      projectId: 'my-project',
      title: 'Test Title',
      tags: ['tag1', 'tag2'],
      priority: 5,
    });

    expect(mockStateManager.enqueueUnified).toHaveBeenCalledWith(
      'text',
      'add',
      'my-project',
      'rules',
      expect.objectContaining({
        content: 'Test rule',
        scope: 'project',
        project_id: 'my-project',
        title: 'Test Title',
        tags: ['tag1', 'tag2'],
        priority: 5,
      }),
      1, // PRIORITY_HIGH
      'main',
      expect.objectContaining({ source: 'mcp_rules_tool' })
    );
  });
});
