import { describe, expect, it } from 'vitest';
import {
  ApprovalDecisionRequestSchema,
  ApprovalOperationSchema,
  ContextBudgetAssessmentSchema,
  EngineKindSchema,
  ExecutionModeSchema,
  MemoryItemSchema,
  PromptPlanSchema,
  RuntimeEventSchema,
  StreamEventSchema,
  UtcIsoTimestampSchema,
  YiDotError,
  isLegalApprovalTransition,
  parseApprovalId,
  parseSessionId,
  parseUserId,
  parseUtcIsoTimestamp,
  parseWorkspaceId,
  toUtcIsoTimestamp,
} from '../src/index.js';

describe('@yidot/protocol contracts', () => {
  it('validates and brands semantic identifiers at the boundary', () => {
    const userId = parseUserId('user_01J0000000000000000000001');
    const wsId = parseWorkspaceId('ws_01J0000000000000000000001');
    const sessionId = parseSessionId('ses_01J0000000000000000000001');
    const approvalId = parseApprovalId('apr_01J0000000000000000000001');

    expect(userId).toBe('user_01J0000000000000000000001');
    expect(wsId).toBe('ws_01J0000000000000000000001');
    expect(sessionId).toBe('ses_01J0000000000000000000001');
    expect(approvalId).toBe('apr_01J0000000000000000000001');

    expect(() => parseUserId('')).toThrow();
    expect(() => parseUserId('   ')).toThrow();
    expect(() => parseSessionId('a'.repeat(129))).toThrow();
  });

  it('keeps EngineKind and ExecutionMode strictly orthogonal', () => {
    expect(EngineKindSchema.parse('coding')).toBe('coding');
    expect(EngineKindSchema.parse('durable')).toBe('durable');
    expect(() => EngineKindSchema.parse('claude')).toThrow();
    expect(() => EngineKindSchema.parse('cloudflare-durable')).toThrow();

    expect(ExecutionModeSchema.parse('container')).toBe('container');
    expect(ExecutionModeSchema.parse('host')).toBe('host');
    expect(() => ExecutionModeSchema.parse('durable')).toThrow();
  });

  it('enforces the exact Approval state transition graph', () => {
    // Legal transitions
    expect(isLegalApprovalTransition('pending', 'approved')).toBe(true);
    expect(isLegalApprovalTransition('pending', 'denied')).toBe(true);
    expect(isLegalApprovalTransition('pending', 'cancelled')).toBe(true);
    expect(isLegalApprovalTransition('approved', 'dispatching')).toBe(true);
    expect(isLegalApprovalTransition('approved', 'denied')).toBe(true);
    expect(isLegalApprovalTransition('approved', 'cancelled')).toBe(true);
    expect(isLegalApprovalTransition('dispatching', 'completed')).toBe(true);
    expect(isLegalApprovalTransition('dispatching', 'uncertain')).toBe(true);

    // Illegal transitions
    expect(isLegalApprovalTransition('pending', 'dispatching')).toBe(false);
    expect(isLegalApprovalTransition('pending', 'completed')).toBe(false);
    expect(isLegalApprovalTransition('denied', 'approved')).toBe(false);
    expect(isLegalApprovalTransition('cancelled', 'approved')).toBe(false);
    expect(isLegalApprovalTransition('completed', 'uncertain')).toBe(false);
    expect(isLegalApprovalTransition('uncertain', 'completed')).toBe(false);
    expect(isLegalApprovalTransition('uncertain', 'dispatching')).toBe(false);
  });

  it('validates discriminated RuntimeEvent, StreamEvent, and Approval schemas', () => {
    const runtimeEv = RuntimeEventSchema.parse({
      type: 'text_delta',
      sessionId: 'ses_1',
      delta: 'hello',
    });
    expect(runtimeEv.type).toBe('text_delta');

    const streamEv = StreamEventSchema.parse({
      eventType: 'tool_use_start',
      scope: 'main',
      displayLevel: 'detail',
      sessionId: 'ses_1',
      turnId: 'turn_1',
      toolName: 'fs.read',
      toolCallId: 'call_1',
    });
    expect(streamEv.eventType).toBe('tool_use_start');

    const op = ApprovalOperationSchema.parse({
      kind: 'mcp.call',
      serverId: 'mcp_1',
      toolName: 'github.create_issue',
      registeredName: 'github.create_issue',
    });
    expect(op.kind).toBe('mcp.call');

    const decision = ApprovalDecisionRequestSchema.parse({
      requestId: 'req_1',
      parametersDigest: 'a'.repeat(64),
      decision: 'approve',
    });
    expect(decision.decision).toBe('approve');
    expect(() =>
      ApprovalDecisionRequestSchema.parse({
        requestId: 'req_1',
        parametersDigest: 'too-short',
        decision: 'approve',
      }),
    ).toThrow();
  });

  it('validates MemoryItem, PromptPlan, ContextBudget, and YiDotError', () => {
    const memory = MemoryItemSchema.parse({
      memoryId: 'mem_1',
      workspaceId: 'ws_1',
      kind: 'decision',
      title: 'Use node:sqlite',
      content: 'Single SQLite engine across the monorepo.',
      status: 'active',
      importance: 0.9,
      confidence: 1,
      revision: 1,
      createdAt: '2026-12-20T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
      provenance: {
        sourceType: 'web_user',
        observedAt: '2026-12-20T00:00:00.000Z',
      },
    });
    expect(memory.kind).toBe('decision');

    const plan = PromptPlanSchema.parse({
      version: 1,
      blocks: [
        {
          id: 'security',
          version: 1,
          scope: 'main',
          owner: 'platform',
          required: true,
          condition: 'always',
          text: 'Never leak secrets.',
          hash: 'b'.repeat(64),
          bytes: 19,
          estimatedTokens: 5,
        },
      ],
      text: 'Never leak secrets.',
      hash: 'c'.repeat(64),
      totalBytes: 19,
      estimatedTokens: 5,
      warnings: [],
      errors: [],
    });
    expect(plan.blocks).toHaveLength(1);

    const budget = ContextBudgetAssessmentSchema.parse({
      status: 'ok',
      startupTokens: 1200,
      totalTokens: 1200,
      maxTokens: 128000,
      warningThreshold: 32000,
      hardThreshold: 51200,
    });
    expect(budget.status).toBe('ok');

    const err = new YiDotError('APPROVAL_TRANSITION_INVALID', 'Invalid move', 409);
    expect(err.code).toBe('APPROVAL_TRANSITION_INVALID');
    expect(err.httpStatus).toBe(409);
  });

  it('enforces canonical 24-char UTC ISO-8601 timestamps and rejects offsets or calendar rollovers', () => {
    const fixed = toUtcIsoTimestamp(new Date('2026-12-20T08:00:00.000Z'));
    expect(fixed).toBe('2026-12-20T08:00:00.000Z');
    expect(parseUtcIsoTimestamp('2026-12-20T08:00:00.123Z')).toBe('2026-12-20T08:00:00.123Z');
    expect(() => UtcIsoTimestampSchema.parse('2026-12-20T09:00:00+08:00')).toThrow();
    expect(() => UtcIsoTimestampSchema.parse('2026-12-20T08:00:00Z')).toThrow();
    expect(() => UtcIsoTimestampSchema.parse('2026-02-30T00:00:00.000Z')).toThrow();
  });
});
