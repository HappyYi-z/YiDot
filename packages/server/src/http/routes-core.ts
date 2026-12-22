import crypto from 'node:crypto';
import type http from 'node:http';
import { canonicalJson, computeSha256Hex } from '@yidot/core';
import {
  EngineKindSchema,
  ExecutionModeSchema,
  MemoryKindSchema,
  YiDotError,
  parseDotId,
  parseMemoryId,
  parseSessionId,
  parseTurnId,
  parseUserId,
  parseWorkspaceId,
  toUtcIsoTimestamp,
} from '@yidot/protocol';
import { z } from 'zod';
import { SingleTurnRequestSchema } from '../types.js';
import {
  hashPassword,
  readJsonBody,
  sendJson,
  verifyPassword,
  type RouteServices,
} from './http-utils.js';
import { requireOwnedActiveDot } from './resource-resolver.js';

const RegisterSchema = z.object({
  username: z.string().trim().min(2).max(64),
  displayName: z.string().trim().min(1).max(64),
  password: z.string().min(8).max(256),
});

const LoginSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(256),
});

const CreateWorkspaceSchema = z.object({
  name: z.string().trim().min(1).max(128),
  dotId: z.string().min(1).max(128).optional(),
  executionMode: ExecutionModeSchema.default('container'),
});

const PatchWorkspaceSchema = z.object({
  name: z.string().trim().min(1).max(128).optional(),
  dotId: z.string().min(1).max(128).optional(),
  executionMode: ExecutionModeSchema.optional(),
});

const CreateSessionSchema = z.object({
  title: z.string().trim().min(1).max(128),
  engineKind: EngineKindSchema.default('coding'),
});

const CreateMemorySchema = z.object({
  kind: MemoryKindSchema,
  title: z.string().min(1).max(256),
  content: z.string().min(1),
  canonicalKey: z.string().max(256).nullable().optional(),
});

const PatchMemorySchema = z.object({
  expectedRevision: z.number().int().positive(),
  title: z.string().min(1).max(256).optional(),
  content: z.string().min(1).optional(),
  kind: MemoryKindSchema.optional(),
});

const PatchOwnerProfileSchema = z.object({
  turnId: z.string().min(1).max(128),
  preferredAddress: z.string().trim().min(1).max(64),
});

const DEFAULT_COOKIE_TTL_MS = 7 * 24 * 3_600_000;

function match(method: string, urlPath: string, expectedMethod: string, re: RegExp): RegExpExecArray | null {
  return method === expectedMethod ? re.exec(urlPath) : null;
}

export async function handleCoreRoutes(
  services: RouteServices,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  urlPath: string,
  searchParams: URLSearchParams,
): Promise<boolean> {
  const method = req.method ?? 'GET';

  if (method === 'POST' && urlPath === '/api/auth/register') {
    const body = RegisterSchema.parse(await readJsonBody(req));
    const nowIso = toUtcIsoTimestamp(services.now());
    const userId = parseUserId(`usr_${crypto.randomUUID()}`);
    const dotId = parseDotId(`dot_${crypto.randomUUID()}`);
    const wsId = parseWorkspaceId(`ws_${crypto.randomUUID()}`);
    const passwordHash = hashPassword(body.password);

    const role = services.db.transaction(() => {
      const countRow = z.object({ c: z.number().int() }).parse(
        services.db.prepareCached('SELECT COUNT(*) AS c FROM users').get(),
      );
      const assignedRole: 'admin' | 'member' = countRow.c === 0 ? 'admin' : 'member';
      services.db.prepareCached(
        `INSERT INTO users(id, username, display_name, password_hash, role, status, permissions_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'active', '[]', ?, ?)`,
      ).run(userId, body.username, body.displayName, passwordHash, assignedRole, nowIso, nowIso);
      const promptsJson = canonicalJson({ identity: 'You are YiDot.', soul: 'Direct and precise.', workflow: 'Verify empirically.', tools: 'Use minimal tools.' });
      const policyJson = canonicalJson({ managedSkills: { mode: 'inherit' }, hostSkills: { mode: 'disabled' }, hostContextEnabled: false, allowedMcpServerIds: [], autoCompactEnabled: true });
      const identityHash = computeSha256Hex(promptsJson);
      services.db.prepareCached(
        `INSERT INTO dots(id, owner_user_id, display_name, is_default, version, prompts_json, policy_json, identity_hash, status, created_at, updated_at)
         VALUES (?, ?, 'YiDot', 1, 1, ?, ?, ?, 'active', ?, ?)`,
      ).run(dotId, userId, promptsJson, policyJson, identityHash, nowIso, nowIso);
      services.db.prepareCached(
        `INSERT INTO dot_prompt_versions(id, dot_id, version, prompts_json, identity_hash, created_at)
         VALUES (?, ?, 1, ?, ?, ?)`,
      ).run(`dpv_${crypto.randomUUID()}`, dotId, promptsJson, identityHash, nowIso);
      // Bootstrap Home Workspace with 0 empty sessions.
      services.db.prepareCached(
        `INSERT INTO workspaces(id, owner_user_id, dot_id, name, dir_name, execution_mode, is_home, onboarding_state, onboarding_revision, memory_store_revision, created_at, updated_at)
         VALUES (?, ?, ?, 'Home', ?, 'container', 1, 'pending', 0, 0, ?, ?)`,
      ).run(wsId, userId, dotId, `home-${userId}`, nowIso, nowIso);
      return assignedRole;
    }, 'immediate');

    const cookie = services.security.issueSessionCookie(userId, DEFAULT_COOKIE_TTL_MS);
    sendJson(res, 201, { user: { userId, username: body.username, displayName: body.displayName, role }, defaultDot: { dotId }, homeWorkspace: { workspaceId: wsId } }, { 'set-cookie': cookie.setCookieHeader });
    return true;
  }

  if (method === 'POST' && urlPath === '/api/auth/login') {
    const body = LoginSchema.parse(await readJsonBody(req));
    const raw: unknown = services.db.prepareCached(
      `SELECT id, password_hash, role, status FROM users WHERE username = ?`,
    ).get(body.username);
    if (raw === undefined) throw new YiDotError('UNAUTHORIZED', 'Invalid credentials', 401);
    const user = z.object({ id: z.string(), password_hash: z.string(), role: z.enum(['admin', 'member']), status: z.enum(['active', 'disabled', 'deleted']) }).parse(raw);
    if (user.status !== 'active' || !verifyPassword(body.password, user.password_hash)) {
      throw new YiDotError('UNAUTHORIZED', 'Invalid credentials', 401);
    }
    const cookie = services.security.issueSessionCookie(parseUserId(user.id), DEFAULT_COOKIE_TTL_MS);
    sendJson(res, 200, { userId: user.id, role: user.role }, { 'set-cookie': cookie.setCookieHeader });
    return true;
  }

  if (method === 'POST' && urlPath === '/api/auth/logout') {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http', { allowDisabledForStopOnly: true });
    services.security.revokeAuthSession(actor.authSessionId);
    services.onAuthSessionRevoked?.(actor.authSessionId);
    sendJson(res, 200, { ok: true }, { 'set-cookie': 'yidot_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0' });
    return true;
  }

  if (method === 'GET' && urlPath === '/api/auth/me') {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const row = z.object({ username: z.string(), display_name: z.string() }).parse(
      services.db.prepareCached('SELECT username, display_name FROM users WHERE id = ?').get(actor.userId),
    );
    sendJson(res, 200, { userId: actor.userId, username: row.username, displayName: row.display_name, role: actor.role, status: actor.status });
    return true;
  }

  let m = match(method, urlPath, 'POST', /^\/api\/admin\/users\/([^/]+)\/revoke-host$/);
  if (m?.[1] !== undefined) {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    if (actor.role !== 'admin') throw new YiDotError('FORBIDDEN', 'Admin required', 403);
    const targetUserId = parseUserId(decodeURIComponent(m[1]));
    await services.security.withHostPrivilegeRevocation(targetUserId, async () => {
      services.db.prepareCached(`UPDATE workspaces SET execution_mode = 'container', updated_at = ? WHERE owner_user_id = ?`)
        .run(toUtcIsoTimestamp(services.now()), targetUserId);
      await services.queue.stopAll();
    });
    sendJson(res, 200, { revoked: true, userId: targetUserId });
    return true;
  }

  if (method === 'GET' && urlPath === '/api/workspaces') {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const rows = services.db.prepareCached(
      `SELECT id AS workspaceId, dot_id AS dotId, name, execution_mode AS executionMode, is_home AS isHome, onboarding_state AS onboardingState
       FROM workspaces WHERE owner_user_id = ? ORDER BY is_home DESC, created_at DESC`,
    ).all(actor.userId);
    sendJson(res, 200, { workspaces: rows });
    return true;
  }

  if (method === 'POST' && urlPath === '/api/workspaces') {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const body = CreateWorkspaceSchema.parse(await readJsonBody(req));
    if (body.executionMode === 'host') services.security.acquireHostExecutionWitness(actor.userId);
    const dotId = body.dotId !== undefined
      ? requireOwnedActiveDot(services.db, actor.userId, parseDotId(body.dotId))
      : z.object({ id: z.string() }).parse(
          services.db.prepareCached("SELECT id FROM dots WHERE owner_user_id = ? AND is_default = 1 AND status = 'active'").get(actor.userId),
        ).id;
    const wsId = parseWorkspaceId(`ws_${crypto.randomUUID()}`);
    const nowIso = toUtcIsoTimestamp(services.now());
    services.db.prepareCached(
      `INSERT INTO workspaces(id, owner_user_id, dot_id, name, dir_name, execution_mode, is_home, onboarding_state, onboarding_revision, memory_store_revision, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 'skipped', 0, 0, ?, ?)`,
    ).run(wsId, actor.userId, dotId, body.name, `ws-${wsId}`, body.executionMode, nowIso, nowIso);
    sendJson(res, 201, { workspaceId: wsId, dotId, name: body.name, executionMode: body.executionMode, isHome: 0, onboardingState: 'skipped' });
    return true;
  }

  m = match(method, urlPath, 'GET', /^\/api\/workspaces\/([^/]+)$/);
  if (m?.[1] !== undefined) {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const wsId = parseWorkspaceId(decodeURIComponent(m[1]));
    services.security.authorizeResource(actor, { kind: 'workspace', id: wsId }, 'read');
    const row = services.db.prepareCached(
      `SELECT id AS workspaceId, dot_id AS dotId, name, execution_mode AS executionMode, is_home AS isHome FROM workspaces WHERE id = ?`,
    ).get(wsId);
    sendJson(res, 200, row);
    return true;
  }

  m = match(method, urlPath, 'PATCH', /^\/api\/workspaces\/([^/]+)$/);
  if (m?.[1] !== undefined) {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const wsId = parseWorkspaceId(decodeURIComponent(m[1]));
    const body = PatchWorkspaceSchema.parse(await readJsonBody(req));
    services.security.authorizeResource(actor, { kind: 'workspace', id: wsId }, body.dotId !== undefined ? 'change_dot' : 'modify');
    if (body.executionMode === 'host') services.security.acquireHostExecutionWitness(actor.userId);
    const targetDotId = body.dotId !== undefined ? requireOwnedActiveDot(services.db, actor.userId, parseDotId(body.dotId)) : undefined;
    const sessions = services.db.prepareCached('SELECT id FROM sessions WHERE workspace_id = ?').all(wsId);
    const leases = await Promise.all(
      sessions.map((s) => services.queue.quiesce({ workspaceId: wsId, sessionId: parseSessionId(z.object({ id: z.string() }).parse(s).id), scope: 'session' })),
    );
    try {
      const nowIso = toUtcIsoTimestamp(services.now());
      if (body.name !== undefined) services.db.prepareCached('UPDATE workspaces SET name = ?, updated_at = ? WHERE id = ?').run(body.name, nowIso, wsId);
      if (targetDotId !== undefined) services.db.prepareCached('UPDATE workspaces SET dot_id = ?, updated_at = ? WHERE id = ?').run(targetDotId, nowIso, wsId);
      if (body.executionMode !== undefined) services.db.prepareCached('UPDATE workspaces SET execution_mode = ?, updated_at = ? WHERE id = ?').run(body.executionMode, nowIso, wsId);
      if (targetDotId !== undefined || body.executionMode !== undefined) {
        await services.onWorkspaceConfigChanged?.(wsId);
      }
    } finally {
      for (const lease of leases) lease.release();
    }
    sendJson(res, 200, { workspaceId: wsId, updated: true });
    return true;
  }

  m = match(method, urlPath, 'DELETE', /^\/api\/workspaces\/([^/]+)$/);
  if (m?.[1] !== undefined) {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const wsId = parseWorkspaceId(decodeURIComponent(m[1]));
    if (services.deleteWorkspace !== undefined) {
      await services.deleteWorkspace(actor, wsId);
    } else {
      services.security.authorizeResource(actor, { kind: 'workspace', id: wsId }, 'delete');
      services.db.prepareCached('DELETE FROM workspaces WHERE id = ?').run(wsId);
    }
    sendJson(res, 200, { deleted: true, workspaceId: wsId });
    return true;
  }

  m = match(method, urlPath, 'POST', /^\/api\/workspaces\/([^/]+)\/sessions$/);
  if (m?.[1] !== undefined) {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const wsId = parseWorkspaceId(decodeURIComponent(m[1]));
    services.security.authorizeResource(actor, { kind: 'workspace', id: wsId }, 'modify');
    const body = CreateSessionSchema.parse(await readJsonBody(req));
    const sessId = parseSessionId(`sess_${crypto.randomUUID()}`);
    const nowIso = toUtcIsoTimestamp(services.now());
    const initCfg = services.orchestrator.computeInitialSessionConfig(wsId);
    services.db.prepareCached(
      `INSERT INTO sessions(id, workspace_id, owner_user_id, title, engine_kind, runtime_state, provider_id, config_fingerprint, runtime_revision, fence_epoch, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'ready', ?, ?, 1, 0, ?, ?)`,
    ).run(sessId, wsId, actor.userId, body.title, body.engineKind, initCfg.providerId, initCfg.configFingerprint, nowIso, nowIso);
    sendJson(res, 201, { sessionId: sessId, workspaceId: wsId, title: body.title, engineKind: body.engineKind, providerId: initCfg.providerId });
    return true;
  }

  m = match(method, urlPath, 'GET', /^\/api\/workspaces\/([^/]+)\/sessions$/);
  if (m?.[1] !== undefined) {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const wsId = parseWorkspaceId(decodeURIComponent(m[1]));
    services.security.authorizeResource(actor, { kind: 'workspace', id: wsId }, 'read');
    const rows = services.db.prepareCached(
      `SELECT id AS sessionId, workspace_id AS workspaceId, title, engine_kind AS engineKind, runtime_state AS runtimeState, updated_at AS updatedAt FROM sessions WHERE workspace_id = ? ORDER BY updated_at DESC`,
    ).all(wsId);
    sendJson(res, 200, { sessions: rows });
    return true;
  }

  m = match(method, urlPath, 'GET', /^\/api\/sessions\/([^/]+)\/snapshot$/);
  if (m?.[1] !== undefined) {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const sessionId = parseSessionId(decodeURIComponent(m[1]));
    sendJson(res, 200, services.orchestrator.getSnapshot(actor, sessionId));
    return true;
  }

  m = match(method, urlPath, 'POST', /^\/api\/sessions\/([^/]+)\/messages$/);
  if (m?.[1] !== undefined) {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const sessionId = parseSessionId(decodeURIComponent(m[1]));
    const body = SingleTurnRequestSchema.parse(await readJsonBody(req));
    sendJson(res, 200, await services.orchestrator.handleTurn(actor, sessionId, body));
    return true;
  }

  m = match(method, urlPath, 'POST', /^\/api\/sessions\/([^/]+)\/stop$/);
  if (m?.[1] !== undefined) {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http', { allowDisabledForStopOnly: true });
    const sessionId = parseSessionId(decodeURIComponent(m[1]));
    services.security.authorizeStopOnly(actor, sessionId);
    await services.stopSession(sessionId);
    sendJson(res, 200, { stopped: true, sessionId });
    return true;
  }

  m = match(method, urlPath, 'GET', /^\/api\/workspaces\/([^/]+)\/memory$/);
  if (m?.[1] !== undefined) {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const wsId = parseWorkspaceId(decodeURIComponent(m[1]));
    sendJson(res, 200, { items: services.memory.list(actor, wsId) });
    return true;
  }

  m = match(method, urlPath, 'GET', /^\/api\/workspaces\/([^/]+)\/memory\/search$/);
  if (m?.[1] !== undefined) {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const wsId = parseWorkspaceId(decodeURIComponent(m[1]));
    const q = searchParams.get('q') ?? '';
    sendJson(res, 200, { hits: services.memory.search(actor, wsId, q) });
    return true;
  }

  m = match(method, urlPath, 'POST', /^\/api\/workspaces\/([^/]+)\/memory$/);
  if (m?.[1] !== undefined) {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const wsId = parseWorkspaceId(decodeURIComponent(m[1]));
    const body = CreateMemorySchema.parse(await readJsonBody(req));
    const item = services.memory.create(
      actor,
      { origin: 'human_turn', workspaceId: wsId, isHomeWorkspace: false, isDefaultDot: false },
      { kind: body.kind, title: body.title, content: body.content, ...(body.canonicalKey !== undefined ? { canonicalKey: body.canonicalKey } : {}), provenance: { sourceType: 'web_user', observedAt: toUtcIsoTimestamp(services.now()) } },
    );
    sendJson(res, 201, item);
    return true;
  }

  m = match(method, urlPath, 'PATCH', /^\/api\/workspaces\/([^/]+)\/memory\/([^/]+)$/);
  if (m?.[1] !== undefined && m[2] !== undefined) {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const wsId = parseWorkspaceId(decodeURIComponent(m[1]));
    const memoryId = parseMemoryId(decodeURIComponent(m[2]));
    const body = PatchMemorySchema.parse(await readJsonBody(req));
    const item = services.memory.update(
      actor,
      { origin: 'human_turn', workspaceId: wsId, isHomeWorkspace: false, isDefaultDot: false },
      memoryId,
      { expectedRevision: body.expectedRevision, ...(body.title !== undefined ? { title: body.title } : {}), ...(body.content !== undefined ? { content: body.content } : {}), ...(body.kind !== undefined ? { kind: body.kind } : {}), provenance: { sourceType: 'web_user', observedAt: toUtcIsoTimestamp(services.now()) } },
    );
    sendJson(res, 200, item);
    return true;
  }

  m = match(method, urlPath, 'PATCH', /^\/api\/workspaces\/([^/]+)\/owner-profile$/);
  if (m?.[1] !== undefined) {
    const actor = services.security.authenticateCookie(req.headers.cookie, 'http');
    const wsId = parseWorkspaceId(decodeURIComponent(m[1]));
    const body = PatchOwnerProfileSchema.parse(await readJsonBody(req));
    const turnId = parseTurnId(body.turnId);
    const updated = services.ownerProfile.setPreferredAddress(
      actor,
      { origin: 'human_turn', workspaceId: wsId, isHomeWorkspace: true, isDefaultDot: true, turnId },
      turnId,
      body.preferredAddress,
    );
    sendJson(res, 200, updated);
    return true;
  }

  return false;
}
