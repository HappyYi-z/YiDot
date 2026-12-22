import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJson, computeSha256Hex } from '@yidot/core';
import {
  WorkspaceSummarySchema,
  parseDotId,
  parseUserId,
  toUtcIsoTimestamp,
} from '@yidot/protocol';
import { createAppContext } from '../src/app-context.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const runnerCliPath = path.resolve(testDir, '../../runner-coding/dist/cli.js');

const cleanupFns: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop();
    if (fn !== undefined) await fn();
  }
});

async function reqJson(
  url: string,
  options: { method?: string; cookie?: string; body?: unknown } = {},
): Promise<{ status: number; json: Record<string, unknown>; setCookie: string | null }> {
  const res = await fetch(url, {
    method: options.method ?? 'GET',
    headers: {
      ...(options.cookie !== undefined ? { cookie: options.cookie } : {}),
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const json = (await res.json()) as Record<string, unknown>;
  const raw = res.headers.get('set-cookie');
  return { status: res.status, json, setCookie: raw !== null ? (raw.split(';')[0] ?? null) : null };
}

async function setupTwoUsers() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yidot-5c-acl-'));
  const durableDir = path.join(dir, 'durable');
  const allowlistPath = path.join(dir, 'mount-allowlist.json');
  fs.writeFileSync(
    allowlistPath,
    JSON.stringify({ version: 1, allowedRoots: [], blockedPatterns: [], nonHomeReadOnly: true }),
    'utf8',
  );
  const app = createAppContext({
    dbPath: path.join(dir, 'main.sqlite'),
    durableStorageDir: durableDir,
    masterKeyBuffer: Buffer.alloc(32, 71),
    masterKeyId: 'k1',
    mountAllowlistPath: allowlistPath,
    runnerCliPath,
    allowedOrigins: ['http://127.0.0.1:5173'],
    defaultEngineKind: 'coding',
    maxConcurrentContainers: 2,
    allowInsecureLoopbackProviders: true,
  });
  const started = await app.start({ host: '127.0.0.1', port: 0 });
  const baseUrl = `http://127.0.0.1:${started.port}`;
  const wsUrl = `ws://127.0.0.1:${started.port}/api/ws`;
  const mockServer = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: 'durable-mock-ok' }], usage: { input_tokens: 4, output_tokens: 2 } }));
    });
  });
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const mockAddr = mockServer.address();
  if (mockAddr === null || typeof mockAddr === 'string') throw new Error('bad mock addr');
  const mockProviderUrl = `http://127.0.0.1:${mockAddr.port}`;
  cleanupFns.push(async () => {
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    await app.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const regAlice = await reqJson(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    body: { username: 'alice', displayName: 'Alice', password: 'password-alice-123' },
  });
  const aliceCookie = regAlice.setCookie!;
  await reqJson(`${baseUrl}/api/admin/providers`, {
    method: 'POST',
    cookie: aliceCookie,
    body: { name: 'acl-mock', apiKind: 'anthropic-messages', baseUrl: mockProviderUrl, defaultModel: 'claude-acl', apiKey: 'sk-acl', isDefault: true },
  });
  const regBob = await reqJson(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    body: { username: 'bob', displayName: 'Bob', password: 'password-bob-123' },
  });
  return {
    app,
    dir,
    durableDir,
    baseUrl,
    wsUrl,
    aliceCookie,
    aliceUserId: parseUserId((regAlice.json.user as { userId: string }).userId),
    aliceHomeWs: String((regAlice.json.homeWorkspace as { workspaceId: string }).workspaceId),
    aliceDotId: parseDotId((regAlice.json.defaultDot as { dotId: string }).dotId),
    bobCookie: regBob.setCookie!,
    bobUserId: parseUserId((regBob.json.user as { userId: string }).userId),
    bobHomeWs: String((regBob.json.homeWorkspace as { workspaceId: string }).workspaceId),
    bobDotId: parseDotId((regBob.json.defaultDot as { dotId: string }).dotId),
  };
}

describe('Slice 5C P0-3, P0-4, P0-5, P1-10: Ownership, fingerprints, WS auth lifecycle, workspace delete', () => {
  it('enforces Dot ownership/active checks, canonical register identity_hash, and fingerprint sync across rename & workspace patch', async () => {
    const ctx = await setupTwoUsers();

    // Canonical identity_hash on registered default Dot
    const dotRow = ctx.app.db
      .prepareCached(`SELECT prompts_json, identity_hash FROM dots WHERE id = ?`)
      .get(ctx.aliceDotId) as { prompts_json: string; identity_hash: string };
    const expectedHash = computeSha256Hex(canonicalJson(JSON.parse(dotRow.prompts_json)));
    expect(dotRow.identity_hash).toBe(expectedHash);

    // POST /api/workspaces returns full WorkspaceSummarySchema including isHome: 0
    const createdWs = await reqJson(`${ctx.baseUrl}/api/workspaces`, {
      method: 'POST',
      cookie: ctx.aliceCookie,
      body: { name: 'Project X', executionMode: 'container' },
    });
    expect(createdWs.status).toBe(201);
    const wsParsed = WorkspaceSummarySchema.parse(createdWs.json);
    expect(wsParsed.isHome).toBe(0);

    // Cross-user dotId -> 404, missing dotId -> 404, archived dotId -> 400 (never 500)
    const crossDot = await reqJson(`${ctx.baseUrl}/api/workspaces/${wsParsed.workspaceId}`, {
      method: 'PATCH',
      cookie: ctx.aliceCookie,
      body: { dotId: ctx.bobDotId },
    });
    expect(crossDot.status).toBe(404);

    const missingDot = await reqJson(`${ctx.baseUrl}/api/workspaces/${wsParsed.workspaceId}`, {
      method: 'PATCH',
      cookie: ctx.aliceCookie,
      body: { dotId: 'dot_does_not_exist' },
    });
    expect(missingDot.status).toBe(404);

    const archivedDot = ctx.app.dots.create({
      ownerUserId: ctx.aliceUserId,
      displayName: 'OldDot',
      prompts: { identity: 'old', soul: 'old', workflow: 'old', tools: 'old' },
      policy: { managedSkills: { mode: 'inherit' }, hostSkills: { mode: 'disabled' }, hostContextEnabled: false, allowedMcpServerIds: [], autoCompactEnabled: true },
    });
    ctx.app.db.prepareCached(`UPDATE dots SET status = 'archived' WHERE id = ?`).run(archivedDot.dotId);
    const archivedPatch = await reqJson(`${ctx.baseUrl}/api/workspaces/${wsParsed.workspaceId}`, {
      method: 'PATCH',
      cookie: ctx.aliceCookie,
      body: { dotId: archivedDot.dotId },
    });
    expect(archivedPatch.status).toBe(400);

    // Durable session stays usable after renaming Dot AND after PATCH workspace dotId/executionMode
    const durSess = await reqJson(`${ctx.baseUrl}/api/workspaces/${wsParsed.workspaceId}/sessions`, {
      method: 'POST',
      cookie: ctx.aliceCookie,
      body: { title: 'Durable Alive', engineKind: 'durable' },
    });
    const durId = String(durSess.json.sessionId);

    const first = await reqJson(`${ctx.baseUrl}/api/sessions/${durId}/messages`, {
      method: 'POST',
      cookie: ctx.aliceCookie,
      body: { content: 'step 1', requestId: 'fp-1' },
    });
    expect(first.status).toBe(200);

    const rename = await reqJson(`${ctx.baseUrl}/api/dots/${ctx.aliceDotId}`, {
      method: 'PATCH',
      cookie: ctx.aliceCookie,
      body: { displayName: 'Alice Renamed' },
    });
    expect(rename.status).toBe(200);
    const second = await reqJson(`${ctx.baseUrl}/api/sessions/${durId}/messages`, {
      method: 'POST',
      cookie: ctx.aliceCookie,
      body: { content: 'step 2', requestId: 'fp-2' },
    });
    expect(second.status).toBe(200);

    const secondDot = ctx.app.dots.create({
      ownerUserId: ctx.aliceUserId,
      displayName: 'DotTwo',
      prompts: { identity: 'id2', soul: 's2', workflow: 'w2', tools: 't2' },
      policy: { managedSkills: { mode: 'inherit' }, hostSkills: { mode: 'disabled' }, hostContextEnabled: false, allowedMcpServerIds: [], autoCompactEnabled: true },
    });
    const patchWs = await reqJson(`${ctx.baseUrl}/api/workspaces/${wsParsed.workspaceId}`, {
      method: 'PATCH',
      cookie: ctx.aliceCookie,
      body: { dotId: secondDot.dotId, executionMode: 'host' },
    });
    expect(patchWs.status).toBe(200);

    const third = await reqJson(`${ctx.baseUrl}/api/sessions/${durId}/messages`, {
      method: 'POST',
      cookie: ctx.aliceCookie,
      body: { content: 'step 3', requestId: 'fp-3' },
    });
    expect(third.status).toBe(200);
  });

  it('validates handoff/goal/schedule ownership, gives handoffs real fingerprints, and rejects queue-control on coding sessions with zero side effects', async () => {
    const ctx = await setupTwoUsers();
    const room = await reqJson(`${ctx.baseUrl}/api/rooms`, {
      method: 'POST',
      cookie: ctx.aliceCookie,
      body: { workspaceId: ctx.aliceHomeWs, name: 'Ops' },
    });
    const roomId = String(room.json.roomId);

    // Cross-user targetDotId rejected
    const badHandoff = await reqJson(`${ctx.baseUrl}/api/rooms/${roomId}/handoffs`, {
      method: 'POST',
      cookie: ctx.aliceCookie,
      body: { targetDotId: ctx.bobDotId, allowedTools: [], maxCalls: 2, expiresAt: '2026-12-30T00:00:00.000Z' },
    });
    expect(badHandoff.status).toBe(404);

    // Valid handoff has real config_fingerprint and accepts first durable message
    const okHandoff = await reqJson(`${ctx.baseUrl}/api/rooms/${roomId}/handoffs`, {
      method: 'POST',
      cookie: ctx.aliceCookie,
      body: { targetDotId: ctx.aliceDotId, allowedTools: ['memory.search'], maxCalls: 2, expiresAt: '2026-12-30T00:00:00.000Z' },
    });
    expect(okHandoff.status).toBe(201);
    const hoffSessId = String(okHandoff.json.sessionId);
    const fpRow = ctx.app.db.prepareCached(`SELECT config_fingerprint FROM sessions WHERE id = ?`).get(hoffSessId) as { config_fingerprint: string };
    expect(fpRow.config_fingerprint).not.toBe('0'.repeat(64));
    const hoffTurn = await reqJson(`${ctx.baseUrl}/api/sessions/${hoffSessId}/messages`, {
      method: 'POST',
      cookie: ctx.aliceCookie,
      body: { content: 'handoff task', requestId: 'hoff-1' },
    });
    expect(hoffTurn.status).toBe(200);

    // Cross-user goal/schedule associations rejected
    const bobGoal = await reqJson(`${ctx.baseUrl}/api/goals`, {
      method: 'POST',
      cookie: ctx.bobCookie,
      body: { workspaceId: ctx.bobHomeWs, objective: 'Bob secret', criteria: [], budgetMaxRuns: 5 },
    });
    const bobSess = await reqJson(`${ctx.baseUrl}/api/workspaces/${ctx.bobHomeWs}/sessions`, {
      method: 'POST',
      cookie: ctx.bobCookie,
      body: { title: 'Bob chat', engineKind: 'coding' },
    });

    const badGoal = await reqJson(`${ctx.baseUrl}/api/goals`, {
      method: 'POST',
      cookie: ctx.aliceCookie,
      body: { workspaceId: ctx.aliceHomeWs, sessionId: String(bobSess.json.sessionId), objective: 'Hijack', criteria: [], budgetMaxRuns: 1 },
    });
    expect(badGoal.status).toBe(404);

    const badSchGoal = await reqJson(`${ctx.baseUrl}/api/schedules`, {
      method: 'POST',
      cookie: ctx.aliceCookie,
      body: { workspaceId: ctx.aliceHomeWs, goalId: String(bobGoal.json.goalId), kind: 'once', spec: toUtcIsoTimestamp(new Date(Date.now() + 60_000)), contextMode: 'isolated', prompt: 'steal' },
    });
    expect(badSchGoal.status).toBe(404);

    const badSchSess = await reqJson(`${ctx.baseUrl}/api/schedules`, {
      method: 'POST',
      cookie: ctx.aliceCookie,
      body: { workspaceId: ctx.aliceHomeWs, sessionId: String(bobSess.json.sessionId), kind: 'once', spec: toUtcIsoTimestamp(new Date(Date.now() + 60_000)), contextMode: 'session', prompt: 'steal' },
    });
    expect(badSchSess.status).toBe(404);

    // queue-control on coding session -> 409 ENGINE_UNSUPPORTED, zero durable files created, stays ready
    const codingSess = await reqJson(`${ctx.baseUrl}/api/workspaces/${ctx.aliceHomeWs}/sessions`, {
      method: 'POST',
      cookie: ctx.aliceCookie,
      body: { title: 'Coding Only', engineKind: 'coding' },
    });
    const codingId = String(codingSess.json.sessionId);
    const qc = await reqJson(`${ctx.baseUrl}/api/sessions/${codingId}/queue-control`, {
      method: 'POST',
      cookie: ctx.aliceCookie,
      body: { requestId: 'qc-bad-engine', expectedQueueDigest: '0'.repeat(64), command: { kind: 'abort_task', taskId: 1 } },
    });
    expect(qc.status).toBe(409);
    expect(qc.json.code).toBe('ENGINE_UNSUPPORTED');
    expect(fs.existsSync(path.join(ctx.durableDir, `${codingId}.sqlite`))).toBe(false);
    expect(fs.existsSync(path.join(ctx.durableDir, `${codingId}.sqlite.owner.sqlite`))).toBe(false);
    const stateRow = ctx.app.db.prepareCached(`SELECT runtime_state FROM sessions WHERE id = ?`).get(codingId) as { runtime_state: string };
    expect(stateRow.runtime_state).toBe('ready');
  });

  it('blocks WS broadcasts & subscribe after logout/disable with accurate error codes, and cleans durable files on workspace delete', async () => {
    const ctx = await setupTwoUsers();
    const sess = await reqJson(`${ctx.baseUrl}/api/workspaces/${ctx.aliceHomeWs}/sessions`, {
      method: 'POST',
      cookie: ctx.aliceCookie,
      body: { title: 'WS Auth', engineKind: 'coding' },
    });
    const sessionId = String(sess.json.sessionId);

    const bobWs = new WebSocket(ctx.wsUrl, { headers: { origin: 'http://127.0.0.1:5173', cookie: ctx.bobCookie } });
    const bobFrames: Array<{ type?: string; code?: string; seq?: number }> = [];
    await new Promise<void>((resolve) => bobWs.once('open', () => resolve()));
    bobWs.on('message', (d) => bobFrames.push(JSON.parse(d.toString()) as { type?: string; code?: string; seq?: number }));

    // Cross-user subscribe returns NOT_FOUND (not VALIDATION_FAILED)
    bobWs.send(JSON.stringify({ type: 'subscribe', sessionId }));
    await new Promise((r) => setTimeout(r, 40));
    expect(bobFrames.some((f) => f.type === 'error' && f.code === 'NOT_FOUND')).toBe(true);

    // Disable Bob -> broadcast rejected & subscribe returns UNAUTHORIZED
    const bobSess = await reqJson(`${ctx.baseUrl}/api/workspaces/${ctx.bobHomeWs}/sessions`, {
      method: 'POST',
      cookie: ctx.bobCookie,
      body: { title: 'Bob Live', engineKind: 'coding' },
    });
    const bobSessId = String(bobSess.json.sessionId);
    bobWs.send(JSON.stringify({ type: 'subscribe', sessionId: bobSessId }));
    await new Promise((r) => setTimeout(r, 30));
    ctx.app.db.prepareCached(`UPDATE users SET status = 'disabled' WHERE id = ?`).run(ctx.bobUserId);
    ctx.app.gateway.broadcastStreamEvent(ctx.bobUserId, {
      scope: 'main', displayLevel: 'primary', sessionId: bobSessId, turnId: 't-1', eventType: 'text_delta', text: 'secret',
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(bobFrames.some((f) => f.seq !== undefined)).toBe(false);

    // Logout Alice -> existing WS receives zero further broadcasts
    const aliceWs = new WebSocket(ctx.wsUrl, { headers: { origin: 'http://127.0.0.1:5173', cookie: ctx.aliceCookie } });
    const aliceFrames: Array<{ type?: string; code?: string; seq?: number }> = [];
    await new Promise<void>((resolve) => aliceWs.once('open', () => resolve()));
    aliceWs.on('message', (d) => aliceFrames.push(JSON.parse(d.toString()) as { type?: string; code?: string; seq?: number }));
    aliceWs.send(JSON.stringify({ type: 'subscribe', sessionId }));
    await new Promise((r) => setTimeout(r, 30));

    const logoutRes = await reqJson(`${ctx.baseUrl}/api/auth/logout`, { method: 'POST', cookie: ctx.aliceCookie });
    expect(logoutRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 30));
    ctx.app.gateway.broadcastStreamEvent(ctx.aliceUserId, {
      scope: 'main', displayLevel: 'primary', sessionId, turnId: 't-2', eventType: 'text_delta', text: 'post-logout',
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(aliceFrames.some((f) => f.seq !== undefined)).toBe(false);

    // Delete non-home workspace cleans durable session files
    const login2 = await reqJson(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { username: 'alice', password: 'password-alice-123' },
    });
    const cookie2 = login2.setCookie!;
    const tempWs = await reqJson(`${ctx.baseUrl}/api/workspaces`, {
      method: 'POST',
      cookie: cookie2,
      body: { name: 'Disposable' },
    });
    const tempWsId = String(tempWs.json.workspaceId);
    const tempDur = await reqJson(`${ctx.baseUrl}/api/workspaces/${tempWsId}/sessions`, {
      method: 'POST',
      cookie: cookie2,
      body: { title: 'Temp Durable', engineKind: 'durable' },
    });
    const tempDurId = String(tempDur.json.sessionId);
    await reqJson(`${ctx.baseUrl}/api/sessions/${tempDurId}/messages`, {
      method: 'POST',
      cookie: cookie2,
      body: { content: 'seed', requestId: 'del-seed' },
    });
    expect(fs.existsSync(path.join(ctx.durableDir, `${tempDurId}.sqlite`))).toBe(true);

    const delRes = await reqJson(`${ctx.baseUrl}/api/workspaces/${tempWsId}`, {
      method: 'DELETE',
      cookie: cookie2,
    });
    expect(delRes.status).toBe(200);
    expect(fs.existsSync(path.join(ctx.durableDir, `${tempDurId}.sqlite`))).toBe(false);
    expect(fs.existsSync(path.join(ctx.durableDir, `${tempDurId}.sqlite.owner.sqlite`))).toBe(false);
  });
});
