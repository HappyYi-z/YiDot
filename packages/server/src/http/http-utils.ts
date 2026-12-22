import crypto from 'node:crypto';
import type http from 'node:http';
import type {
  ApprovalLedger,
  AuthPrincipal,
  DatabaseContext,
  DotRegistry,
  MemoryService,
  OwnerProfileService,
  SecurityKernel,
  UsageStore,
} from '@yidot/core';
import { YiDotError, type DotId, type SessionId, type WorkspaceId } from '@yidot/protocol';
import type { GoalEngine, QueueControlReceipt, QueueControlRequest } from '@yidot/runtime-durable';
import { z } from 'zod';
import type { ChannelRouter } from '../channels/channel-router.js';
import type { Scheduler } from '../orchestration/scheduler.js';
import type { SessionQueue } from '../orchestration/session-queue.js';
import type { TurnOrchestrator } from '../orchestration/turn-orchestrator.js';
import type { ProviderRegistry } from '../providers/provider-client.js';
import type { RoomService } from '../rooms/room-service.js';

export const MAX_JSON_BODY_BYTES = 1024 * 1024;

export interface RouteServices {
  readonly db: DatabaseContext;
  readonly security: SecurityKernel;
  readonly dots: DotRegistry;
  readonly memory: MemoryService;
  readonly ownerProfile: OwnerProfileService;
  readonly approvals: ApprovalLedger;
  readonly usage: UsageStore;
  readonly queue: SessionQueue;
  readonly orchestrator: TurnOrchestrator;
  readonly scheduler: Scheduler;
  readonly goals: GoalEngine;
  readonly rooms: RoomService;
  readonly channels: ChannelRouter;
  readonly providers: ProviderRegistry;
  readonly durableQueueControl?: (
    actor: AuthPrincipal,
    sessionId: SessionId,
    request: QueueControlRequest,
  ) => Promise<QueueControlReceipt>;
  readonly stopSession: (sessionId: SessionId) => Promise<void>;
  readonly deleteWorkspace?: (actor: AuthPrincipal, workspaceId: WorkspaceId) => Promise<void>;
  readonly onWorkspaceConfigChanged?: (workspaceId: WorkspaceId) => Promise<void>;
  readonly onDotUpdated?: (dotId: DotId) => Promise<void>;
  readonly onAuthSessionRevoked?: (authSessionId: string) => void;
  readonly now: () => Date;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = parts[1];
  const expectedHex = parts[2];
  if (salt === undefined || expectedHex === undefined) return false;
  const expected = Buffer.from(expectedHex, 'hex');
  const actual = crypto.scryptSync(password, salt, expected.byteLength);
  if (actual.byteLength !== expected.byteLength) return false;
  return crypto.timingSafeEqual(actual, expected);
}

export async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      throw new YiDotError('VALIDATION_FAILED', 'Request body exceeds 1 MiB limit', 413);
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (raw.trim().length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed;
  } catch {
    throw new YiDotError('VALIDATION_FAILED', 'Malformed JSON body', 400);
  }
}

export function sendJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  res.writeHead(status, {
    'content-type': 'application/json',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

export function mapErrorToHttp(error: unknown): {
  readonly status: number;
  readonly body: { readonly code: string; readonly message: string };
} {
  if (error instanceof YiDotError) {
    return { status: error.httpStatus, body: { code: error.code, message: error.message } };
  }
  if (error instanceof z.ZodError) {
    return { status: 400, body: { code: 'VALIDATION_FAILED', message: error.message } };
  }
  return {
    status: 500,
    body: {
      code: 'INTERNAL_ERROR',
      message: error instanceof Error ? error.message : 'internal_error',
    },
  };
}
