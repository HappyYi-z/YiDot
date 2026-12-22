import type http from 'node:http';
import { DotPolicySchema, DotPromptsSchema } from '@yidot/core';
import {
  ApprovalDecisionRequestSchema,
  Sha256HexSchema,
  parseApprovalId,
  parseDotId,
  parseGoalId,
  parseGrantId,
  parseRoomId,
  parseScheduleId,
  parseSessionId,
  parseUtcIsoTimestamp,
  parseWorkspaceId,
  toUtcIsoTimestamp,
} from '@yidot/protocol';
import { z } from 'zod';
import { CreateProviderInputSchema } from '../providers/provider-client.js';
import { readJsonBody, sendJson, type RouteServices } from './http-utils.js';
import { requireOwnedSessionInWorkspace } from './resource-resolver.js';

const CreateDotSchema = z.object({
  displayName: z.string().trim().min(1).max(64),
  isDefault: z.boolean().default(false),
  prompts: DotPromptsSchema,
  policy: DotPolicySchema,
});

const CreateScheduleSchema = z.object({
  workspaceId: z.string().min(1),
  sessionId: z.string().min(1).nullable().optional(),
  goalId: z.string().min(1).nullable().optional(),
  kind: z.enum(['cron', 'interval', 'once']),
  spec: z.string().min(1),
  contextMode: z.enum(['session', 'isolated']).default('isolated'),
  prompt: z.string().trim().min(1),
});

const CreateGoalSchema = z.object({
  workspaceId: z.string().min(1),
  sessionId: z.string().min(1).nullable().optional(),
  objective: z.string().trim().min(1),
  criteria: z.array(z.string()).default([]),
  frozenContextDigest: Sha256HexSchema.optional(),
  budgetMaxRuns: z.number().int().positive(),
});

const RevisionBodySchema = z.object({
  expectedRevision: z.number().int().positive(),
});

const CreateRoomSchema = z.object({
  workspaceId: z.string().min(1),
  name: z.string().trim().min(1).max(128),
  description: z.string().max(1024).optional(),
});

const PostRoomMessageSchema = z.object({
  content: z.string().trim().min(1).max(64_000),
});

const CreateHandoffSchema = z.object({
  targetDotId: z.string().min(1),
  sourceMessageId: z.string().nullable().optional(),
  allowedTools: z.array(z.string().min(1)).default([]),
  maxCalls: z.number().int().nonnegative().default(5),
  expiresAt: z.string().min(1),
});

function match(method: string, urlPath: string, expectedMethod: string, re: RegExp): RegExpExecArray | null {
  return method === expectedMethod ? re.exec(urlPath) : null;
}

export async function handleWorkRoutes(
  services: RouteServices,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  urlPath: string,
): Promise<boolean> {
  const method = req.method ?? 'GET';

  if (method === 'GET' && urlPath === '/api/admin/providers') {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    sendJson(res, 200, { providers: services.providers.listProviders(actor) });
    return true;
  }

  if (method === 'POST' && urlPath === '/api/admin/providers') {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const body = CreateProviderInputSchema.parse(await readJsonBody(req));
    sendJson(res, 201, services.providers.createProvider(actor, body));
    return true;
  }

  if (method === 'POST' && urlPath === '/api/dots') {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const body = CreateDotSchema.parse(await readJsonBody(req));
    sendJson(res, 201, services.dots.create({ ownerUserId: actor.userId, ...body }));
    return true;
  }

  let m = match(method, urlPath, 'GET', /^\/api\/sessions\/([^/]+)\/approvals$/);
  if (m?.[1] !== undefined) {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const sessionId = parseSessionId(decodeURIComponent(m[1]));
    services.security.authorizeResource(actor, { kind: 'session', id: sessionId }, 'read');
    sendJson(res, 200, { approvals: services.approvals.listSessionApprovals(sessionId, actor.userId) });
    return true;
  }

  m = match(method, urlPath, 'POST', /^\/api\/approvals\/([^/]+)\/decision$/);
  if (m?.[1] !== undefined) {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const approvalId = parseApprovalId(decodeURIComponent(m[1]));
    const witness = services.security.authorizeResource(actor, { kind: 'approval', id: approvalId }, 'decide');
    const body = ApprovalDecisionRequestSchema.parse(await readJsonBody(req));
    sendJson(res, 200, services.approvals.decideApproval(witness, body));
    return true;
  }

  m = match(method, urlPath, 'POST', /^\/api\/grants\/([^/]+)\/revoke$/);
  if (m?.[1] !== undefined) {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const grantId = parseGrantId(decodeURIComponent(m[1]));
    const witness = services.security.authorizeResource(actor, { kind: 'grant', id: grantId }, 'modify');
    sendJson(res, 200, services.approvals.revokeGrant(witness));
    return true;
  }

  if (method === 'GET' && urlPath === '/api/schedules') {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    sendJson(res, 200, { schedules: services.scheduler.listSchedules(actor) });
    return true;
  }

  if (method === 'POST' && urlPath === '/api/schedules') {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const body = CreateScheduleSchema.parse(await readJsonBody(req));
    const created = services.scheduler.createSchedule(actor, {
      workspaceId: parseWorkspaceId(body.workspaceId),
      sessionId: body.sessionId != null ? parseSessionId(body.sessionId) : null,
      goalId: body.goalId != null ? parseGoalId(body.goalId) : null,
      kind: body.kind,
      spec: body.spec,
      contextMode: body.contextMode,
      prompt: body.prompt,
    });
    sendJson(res, 201, created);
    return true;
  }

  m = match(method, urlPath, 'GET', /^\/api\/schedules\/([^/]+)\/runs$/);
  if (m?.[1] !== undefined) {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const scheduleId = parseScheduleId(decodeURIComponent(m[1]));
    sendJson(res, 200, { runs: services.scheduler.listScheduleRuns(actor, scheduleId) });
    return true;
  }

  if (method === 'POST' && urlPath === '/api/goals') {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const body = CreateGoalSchema.parse(await readJsonBody(req));
    const workspaceId = parseWorkspaceId(body.workspaceId);
    services.security.authorizeResource(actor, { kind: 'workspace', id: workspaceId }, 'modify');
    const boundSessionId =
      body.sessionId != null
        ? requireOwnedSessionInWorkspace(services.db, actor.userId, workspaceId, parseSessionId(body.sessionId)).sessionId
        : null;
    const created = services.goals.createGoal({
      ownerUserId: actor.userId,
      workspaceId,
      sessionId: boundSessionId,
      objective: body.objective,
      criteria: body.criteria,
      frozenContextDigest: body.frozenContextDigest ?? '0'.repeat(64),
      budgetMaxRuns: body.budgetMaxRuns,
    });
    sendJson(res, 201, created);
    return true;
  }

  m = match(method, urlPath, 'POST', /^\/api\/goals\/([^/]+)\/pause$/);
  if (m?.[1] !== undefined) {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const goalId = parseGoalId(decodeURIComponent(m[1]));
    services.security.authorizeResource(actor, { kind: 'goal', id: goalId }, 'modify');
    const body = RevisionBodySchema.parse(await readJsonBody(req));
    sendJson(res, 200, await services.goals.pauseGoal({ goalId, expectedRevision: body.expectedRevision }));
    return true;
  }

  m = match(method, urlPath, 'POST', /^\/api\/goals\/([^/]+)\/cancel$/);
  if (m?.[1] !== undefined) {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const goalId = parseGoalId(decodeURIComponent(m[1]));
    services.security.authorizeResource(actor, { kind: 'goal', id: goalId }, 'modify');
    const body = RevisionBodySchema.parse(await readJsonBody(req));
    sendJson(res, 200, await services.goals.cancelGoal({ goalId, expectedRevision: body.expectedRevision }));
    return true;
  }

  if (method === 'GET' && urlPath === '/api/rooms') {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    sendJson(res, 200, { rooms: services.rooms.listRooms(actor) });
    return true;
  }

  if (method === 'POST' && urlPath === '/api/rooms') {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const body = CreateRoomSchema.parse(await readJsonBody(req));
    const created = services.rooms.createRoom(actor, {
      workspaceId: parseWorkspaceId(body.workspaceId),
      name: body.name,
      ...(body.description !== undefined ? { description: body.description } : {}),
    });
    sendJson(res, 201, created);
    return true;
  }

  m = match(method, urlPath, 'POST', /^\/api\/rooms\/([^/]+)\/messages$/);
  if (m?.[1] !== undefined) {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const roomId = parseRoomId(decodeURIComponent(m[1]));
    const body = PostRoomMessageSchema.parse(await readJsonBody(req));
    sendJson(res, 201, services.rooms.postMessage(actor, roomId, body));
    return true;
  }

  m = match(method, urlPath, 'POST', /^\/api\/rooms\/([^/]+)\/handoffs$/);
  if (m?.[1] !== undefined) {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const roomId = parseRoomId(decodeURIComponent(m[1]));
    const body = CreateHandoffSchema.parse(await readJsonBody(req));
    const created = services.rooms.createHandoffToDot(actor, roomId, {
      targetDotId: parseDotId(body.targetDotId),
      sourceMessageId: body.sourceMessageId ?? null,
      allowedTools: body.allowedTools,
      maxCalls: body.maxCalls,
      expiresAt: parseUtcIsoTimestamp(body.expiresAt ?? toUtcIsoTimestamp(services.now())),
    });
    sendJson(res, 201, created);
    return true;
  }

  return false;
}
