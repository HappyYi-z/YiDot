import type http from 'node:http';
import { DotPolicySchema, DotPromptsSchema } from '@yidot/core';
import {
  QueueControlCommandWireSchema,
  Sha256HexSchema,
  YiDotError,
  parseDotId,
  parseDurableTaskToken,
  parseMemoryId,
  parseRequestId,
  parseRoomId,
  parseSessionId,
  parseWorkspaceId,
  parseQueueDigest,
} from '@yidot/protocol';
import type { QueueControlCommand } from '@yidot/runtime-durable';
import { z } from 'zod';
import { readJsonBody, sendJson, type RouteServices } from './http-utils.js';
import { requireOwnedSessionWithEngine } from './resource-resolver.js';

const PatchDotSchema = z.object({
  displayName: z.string().trim().min(1).max(64).optional(),
  prompts: DotPromptsSchema.optional(),
  policy: DotPolicySchema.optional(),
});

const DeleteMemoryBodySchema = z.object({
  expectedRevision: z.number().int().positive().optional(),
});

const QueueControlBodySchema = z.object({
  requestId: z.string().trim().min(1).max(256),
  expectedQueueDigest: Sha256HexSchema,
  command: QueueControlCommandWireSchema,
});

function match(method: string, urlPath: string, expectedMethod: string, re: RegExp): RegExpExecArray | null {
  return method === expectedMethod ? re.exec(urlPath) : null;
}

function toDurableQueueCommand(cmd: z.infer<typeof QueueControlCommandWireSchema>): QueueControlCommand {
  switch (cmd.kind) {
    case 'edit':
      return { kind: 'edit', targetInputId: cmd.targetInputId, newContent: cmd.newContent };
    case 'cancel':
      return { kind: 'cancel', targetInputId: cmd.targetInputId };
    case 'steer':
      return { kind: 'steer', targetInputId: cmd.targetInputId };
    case 'reorder':
      return { kind: 'reorder', orderedInputIds: cmd.orderedInputIds };
    case 'abort_task':
      return { kind: 'abort_task', taskId: parseDurableTaskToken(cmd.taskId) };
    default: {
      const _exhaustive: never = cmd;
      throw new YiDotError('VALIDATION_FAILED', `Unsupported command: ${String(_exhaustive)}`, 400);
    }
  }
}

export async function handleWebSupportRoutes(
  services: RouteServices,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  urlPath: string,
  searchParams: URLSearchParams,
): Promise<boolean> {
  const method = req.method ?? 'GET';

  if (method === 'GET' && urlPath === '/api/dots') {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    sendJson(res, 200, { dots: services.dots.listByOwner(actor.userId) });
    return true;
  }

  let m = match(method, urlPath, 'PATCH', /^\/api\/dots\/([^/]+)$/);
  if (m?.[1] !== undefined) {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const dotId = parseDotId(decodeURIComponent(m[1]));
    services.security.authorizeResource(actor, { kind: 'dot', id: dotId }, 'modify');
    const body = PatchDotSchema.parse(await readJsonBody(req));
    const updated = services.dots.update(dotId, {
      ...(body.displayName !== undefined ? { displayName: body.displayName } : {}),
      ...(body.prompts !== undefined ? { prompts: body.prompts } : {}),
      ...(body.policy !== undefined ? { policy: body.policy } : {}),
    });
    await services.onDotUpdated?.(dotId);
    sendJson(res, 200, updated);
    return true;
  }

  m = match(method, urlPath, 'GET', /^\/api\/dots\/([^/]+)\/versions$/);
  if (m?.[1] !== undefined) {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const dotId = parseDotId(decodeURIComponent(m[1]));
    services.security.authorizeResource(actor, { kind: 'dot', id: dotId }, 'read');
    sendJson(res, 200, { versions: services.dots.listPromptVersions(dotId) });
    return true;
  }

  m = match(method, urlPath, 'DELETE', /^\/api\/workspaces\/([^/]+)\/memory\/([^/]+)$/);
  if (m?.[1] !== undefined && m[2] !== undefined) {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const wsId = parseWorkspaceId(decodeURIComponent(m[1]));
    const memoryId = parseMemoryId(decodeURIComponent(m[2]));
    const rawRev = searchParams.get('expectedRevision');
    let expectedRevision: number | undefined;
    if (rawRev !== null && /^\d+$/.test(rawRev)) {
      expectedRevision = Number.parseInt(rawRev, 10);
    } else {
      const body = DeleteMemoryBodySchema.parse(await readJsonBody(req));
      expectedRevision = body.expectedRevision;
    }
    if (expectedRevision === undefined || !Number.isInteger(expectedRevision) || expectedRevision <= 0) {
      throw new YiDotError('VALIDATION_FAILED', 'expectedRevision must be a positive integer', 400);
    }
    services.memory.forget(
      actor,
      { origin: 'human_turn', workspaceId: wsId, isHomeWorkspace: false, isDefaultDot: false },
      memoryId,
      expectedRevision,
    );
    sendJson(res, 200, { deleted: true, memoryId });
    return true;
  }

  if (method === 'GET' && urlPath === '/api/goals') {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    sendJson(res, 200, { goals: services.goals.listGoals(actor.userId) });
    return true;
  }

  if (method === 'GET' && urlPath === '/api/usage/summary') {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    sendJson(res, 200, services.usage.summarize({ userId: actor.userId }));
    return true;
  }

  m = match(method, urlPath, 'GET', /^\/api\/rooms\/([^/]+)\/messages$/);
  if (m?.[1] !== undefined) {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const roomId = parseRoomId(decodeURIComponent(m[1]));
    sendJson(res, 200, { messages: services.rooms.listMessages(actor, roomId) });
    return true;
  }

  m = match(method, urlPath, 'POST', /^\/api\/sessions\/([^/]+)\/queue-control$/);
  if (m?.[1] !== undefined) {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const sessionId = parseSessionId(decodeURIComponent(m[1]));
    services.security.authorizeResource(actor, { kind: 'session', id: sessionId }, 'modify');
    // P0-4: Enforce engine_kind === 'durable' BEFORE touching durable storage or queue-control.
    requireOwnedSessionWithEngine(services.db, actor.userId, sessionId, 'durable');
    const body = QueueControlBodySchema.parse(await readJsonBody(req));
    if (services.durableQueueControl === undefined) {
      throw new YiDotError('ENGINE_UNSUPPORTED', 'Queue control is not configured', 501);
    }
    const receipt = await services.durableQueueControl(actor, sessionId, {
      requestId: parseRequestId(body.requestId),
      expectedQueueDigest: parseQueueDigest(body.expectedQueueDigest),
      command: toDurableQueueCommand(body.command),
    });
    if (receipt.state === 'rejected' && receipt.reason === 'QUEUE_DIGEST_MISMATCH') {
      sendJson(res, 409, {
        code: 'QUEUE_DIGEST_MISMATCH',
        message: 'Queue state changed; refresh before retrying.',
        receipt,
      });
      return true;
    }
    sendJson(res, 200, receipt);
    return true;
  }

  return false;
}
