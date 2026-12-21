import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AuthMeResponseSchema,
  DotListResponseSchema,
  DotVersionsResponseSchema,
  GoalListResponseSchema,
  RoomMessageListResponseSchema,
  SessionSnapshotResponseSchema,
  UsageSummaryResponseSchema,
  parseSessionId,
} from '@yidot/protocol';
import { createAppContext } from '../src/app-context.js';
import { HttpWsGateway } from '../src/http/gateway.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const runnerCliPath = path.resolve(testDir, '../../runner-coding/dist/cli.js');

const cleanupFns: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop();
    if (fn !== undefined) await fn();
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupFns.push(async () => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeAllowlist(dir: string): string {
  const allowlistPath = path.join(dir, 'mount-allowlist.json');
  fs.writeFileSync(
    allowlistPath,
    JSON.stringify({ version: 1, allowedRoots: [], blockedPatterns: [], nonHomeReadOnly: true }),
    'utf8',
  );
  return allowlistPath;
}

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
  const rawSetCookie = res.headers.get('set-cookie');
  return {
    status: res.status,
    json,
    setCookie: rawSetCookie !== null ? (rawSetCookie.split(';')[0] ?? null) : null,
  };
}

async function startMockAnthropic(): Promise<{ baseUrl: string; getCallCount: () => number }> {
  let calls = 0;
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/messages') {
      calls += 1;
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            content: [{ type: 'text', text: `mock-reply-${calls}` }],
            usage: { input_tokens: 12, output_tokens: 7, cache_read_input_tokens: 0 },
          }),
        );
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (addr === null || typeof addr === 'string') {
    throw new Error('Unexpected mock server address');
  }
  cleanupFns.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { baseUrl: `http://127.0.0.1:${addr.port}`, getCallCount: () => calls };
}

describe('Slice 5B.1 web API contracts & static SPA hosting', () => {
  it('supports enriched /auth/me, dots CRUD/versions, enriched snapshot, coding requestId idempotency, memory DELETE CAS, goals/usage/room messages', async () => {
    const dir = makeTempDir('yidot-5b1-');
    const mockAnthropic = await startMockAnthropic();
    const app = createAppContext({
      dbPath: ':memory:',
      durableStorageDir: path.join(dir, 'durable'),
      masterKeyBuffer: Buffer.alloc(32, 31),
      masterKeyId: 'k1',
      mountAllowlistPath: makeAllowlist(dir),
      runnerCliPath,
      allowedOrigins: ['http://127.0.0.1:5173'],
      defaultEngineKind: 'coding',
      maxConcurrentContainers: 2,
      allowInsecureLoopbackProviders: true,
    });
    const started = await app.start({ host: '127.0.0.1', port: 0 });
    const baseUrl = `http://127.0.0.1:${started.port}`;
    cleanupFns.push(async () => {
      await app.shutdown();
    });

    // 1. Register admin & member
    const regAlice = await reqJson(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      body: { username: 'alice', displayName: 'Alice Lin', password: 'password-alice-123' },
    });
    expect(regAlice.status).toBe(201);
    const aliceCookie = regAlice.setCookie!;
    const aliceHomeWs = String((regAlice.json.homeWorkspace as { workspaceId: string }).workspaceId);
    const aliceDotId = String((regAlice.json.defaultDot as { dotId: string }).dotId);

    const regBob = await reqJson(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      body: { username: 'bob', displayName: 'Bob Wu', password: 'password-bob-123' },
    });
    expect(regBob.status).toBe(201);
    const bobCookie = regBob.setCookie!;

    // Enriched GET /api/auth/me
    const meRes = await reqJson(`${baseUrl}/api/auth/me`, { cookie: aliceCookie });
    expect(meRes.status).toBe(200);
    const me = AuthMeResponseSchema.parse(meRes.json);
    expect(me.username).toBe('alice');
    expect(me.displayName).toBe('Alice Lin');
    expect(me.role).toBe('admin');

    // 2. GET /api/dots, PATCH /api/dots/:id, GET /api/dots/:id/versions + cross-user isolation
    const dotsRes = await reqJson(`${baseUrl}/api/dots`, { cookie: aliceCookie });
    expect(dotsRes.status).toBe(200);
    const dots = DotListResponseSchema.parse(dotsRes.json);
    expect(dots.dots.length).toBeGreaterThanOrEqual(1);
    expect(dots.dots[0]?.dotId).toBe(aliceDotId);

    const crossDotPatch = await reqJson(`${baseUrl}/api/dots/${aliceDotId}`, {
      method: 'PATCH',
      cookie: bobCookie,
      body: { displayName: 'Hijacked' },
    });
    expect(crossDotPatch.status).toBe(404);

    const patchedDot = await reqJson(`${baseUrl}/api/dots/${aliceDotId}`, {
      method: 'PATCH',
      cookie: aliceCookie,
      body: { displayName: 'Nova' },
    });
    expect(patchedDot.status).toBe(200);
    expect(patchedDot.json.displayName).toBe('Nova');
    expect(patchedDot.json.version).toBe(2);

    const versionsRes = await reqJson(`${baseUrl}/api/dots/${aliceDotId}/versions`, { cookie: aliceCookie });
    expect(versionsRes.status).toBe(200);
    const versions = DotVersionsResponseSchema.parse(versionsRes.json);
    expect(versions.versions.length).toBe(2);

    // 3. Configure local mock provider & create coding session
    const prov = await reqJson(`${baseUrl}/api/admin/providers`, {
      method: 'POST',
      cookie: aliceCookie,
      body: {
        name: 'local-mock',
        apiKind: 'anthropic-messages',
        baseUrl: mockAnthropic.baseUrl,
        defaultModel: 'claude-mock',
        apiKey: 'sk-test-local-key',
        isDefault: true,
      },
    });
    expect(prov.status).toBe(201);

    const createdSess = await reqJson(`${baseUrl}/api/workspaces/${aliceHomeWs}/sessions`, {
      method: 'POST',
      cookie: aliceCookie,
      body: { title: 'Contract Session', engineKind: 'coding' },
    });
    expect(createdSess.status).toBe(201);
    const sessionId = String(createdSess.json.sessionId);

    // 4. Coding turn requestId idempotency (replay + conflict)
    const turn1 = await reqJson(`${baseUrl}/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      cookie: aliceCookie,
      body: { content: 'hello idempotent', requestId: 'req-idem-1' },
    });
    expect(turn1.status).toBe(200);
    expect(turn1.json.replyText).toBe('mock-reply-1');
    expect(mockAnthropic.getCallCount()).toBe(1);

    const turnReplay = await reqJson(`${baseUrl}/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      cookie: aliceCookie,
      body: { content: 'hello idempotent', requestId: 'req-idem-1' },
    });
    expect(turnReplay.status).toBe(200);
    expect(turnReplay.json.replyText).toBe('mock-reply-1');
    expect(turnReplay.json.turnId).toBe(turn1.json.turnId);
    expect(mockAnthropic.getCallCount()).toBe(1);

    const turnConflict = await reqJson(`${baseUrl}/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      cookie: aliceCookie,
      body: { content: 'different payload', requestId: 'req-idem-1' },
    });
    expect(turnConflict.status).toBe(409);
    expect(turnConflict.json.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(mockAnthropic.getCallCount()).toBe(1);

    // 5. Enriched GET /api/sessions/:id/snapshot
    const snapRes = await reqJson(`${baseUrl}/api/sessions/${sessionId}/snapshot`, { cookie: aliceCookie });
    expect(snapRes.status).toBe(200);
    const snap = SessionSnapshotResponseSchema.parse(snapRes.json);
    expect(snap.session.sessionId).toBe(sessionId);
    expect(snap.messages.length).toBe(2);
    expect(snap.messages[0]?.senderKind).toBe('user');
    expect(snap.messages[1]?.senderKind).toBe('dot');
    expect(snap.preview.sessionId).toBe(sessionId);
    expect(snap.budget.status).toBeDefined();
    expect(typeof snap.latestSeq).toBe('number');
    expect(snap.latestSeq).toBeGreaterThanOrEqual(1);

    // 6. Memory DELETE with expectedRevision CAS
    const mem = await reqJson(`${baseUrl}/api/workspaces/${aliceHomeWs}/memory`, {
      method: 'POST',
      cookie: aliceCookie,
      body: { kind: 'fact', title: 'Pref', content: 'Dark mode off' },
    });
    expect(mem.status).toBe(201);
    const memId = String(mem.json.memoryId);

    const staleDel = await reqJson(`${baseUrl}/api/workspaces/${aliceHomeWs}/memory/${memId}?expectedRevision=99`, {
      method: 'DELETE',
      cookie: aliceCookie,
    });
    expect(staleDel.status).toBe(409);
    expect(staleDel.json.code).toBe('REVISION_CONFLICT');

    const okDel = await reqJson(`${baseUrl}/api/workspaces/${aliceHomeWs}/memory/${memId}?expectedRevision=1`, {
      method: 'DELETE',
      cookie: aliceCookie,
    });
    expect(okDel.status).toBe(200);
    expect(okDel.json.deleted).toBe(true);

    // 7. GET /api/goals (owner isolated)
    const goalCreate = await reqJson(`${baseUrl}/api/goals`, {
      method: 'POST',
      cookie: aliceCookie,
      body: { workspaceId: aliceHomeWs, objective: 'Verify goals list', criteria: ['listed'], budgetMaxRuns: 3 },
    });
    expect(goalCreate.status).toBe(201);
    const aliceGoals = GoalListResponseSchema.parse((await reqJson(`${baseUrl}/api/goals`, { cookie: aliceCookie })).json);
    expect(aliceGoals.goals.length).toBe(1);
    const bobGoals = GoalListResponseSchema.parse((await reqJson(`${baseUrl}/api/goals`, { cookie: bobCookie })).json);
    expect(bobGoals.goals.length).toBe(0);

    // 8. GET /api/usage/summary
    const usageRes = await reqJson(`${baseUrl}/api/usage/summary`, { cookie: aliceCookie });
    expect(usageRes.status).toBe(200);
    const usage = UsageSummaryResponseSchema.parse(usageRes.json);
    expect(usage.totalRuns).toBe(1);
    expect(usage.unpricedRuns).toBe(1);
    expect(usage.inputTokens).toBe(12);
    expect(usage.outputTokens).toBe(7);

    // 9. GET /api/rooms/:id/messages
    const roomRes = await reqJson(`${baseUrl}/api/rooms`, {
      method: 'POST',
      cookie: aliceCookie,
      body: { workspaceId: aliceHomeWs, name: 'Design' },
    });
    expect(roomRes.status).toBe(201);
    const roomId = String(roomRes.json.roomId);
    const postMsg = await reqJson(`${baseUrl}/api/rooms/${roomId}/messages`, {
      method: 'POST',
      cookie: aliceCookie,
      body: { content: 'First room note' },
    });
    expect(postMsg.status).toBe(201);
    const roomMsgsRes = await reqJson(`${baseUrl}/api/rooms/${roomId}/messages`, { cookie: aliceCookie });
    expect(roomMsgsRes.status).toBe(200);
    const roomMsgs = RoomMessageListResponseSchema.parse(roomMsgsRes.json);
    expect(roomMsgs.messages.length).toBe(1);
    expect(roomMsgs.messages[0]?.content).toBe('First room note');

    // 10. Durable queue-control CAS (409 on stale queue digest)
    const durableSess = await reqJson(`${baseUrl}/api/workspaces/${aliceHomeWs}/sessions`, {
      method: 'POST',
      cookie: aliceCookie,
      body: { title: 'Durable Queue Test', engineKind: 'durable' },
    });
    expect(durableSess.status).toBe(201);
    const durableSessionId = parseSessionId(durableSess.json.sessionId);

    const durableTurn = await reqJson(`${baseUrl}/api/sessions/${durableSessionId}/messages`, {
      method: 'POST',
      cookie: aliceCookie,
      body: { content: 'durable seed', requestId: 'dur-seed-1' },
    });
    expect(durableTurn.status).toBe(200);
    const seedReceiptId = String(durableTurn.json.receiptId);

    const badQueue = await reqJson(`${baseUrl}/api/sessions/${durableSessionId}/queue-control`, {
      method: 'POST',
      cookie: aliceCookie,
      body: {
        requestId: 'qc-stale-1',
        expectedQueueDigest: 'f'.repeat(64),
        command: { kind: 'cancel', targetInputId: seedReceiptId },
      },
    });
    expect(badQueue.status).toBe(409);
    expect(badQueue.json.code).toBe('QUEUE_DIGEST_MISMATCH');
  });

  it('serves static SPA assets safely with cache headers, SPA fallback, and path traversal rejection', async () => {
    const dir = makeTempDir('yidot-static-');
    const webDir = path.join(dir, 'app');
    fs.mkdirSync(path.join(webDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><html><body>yidot-spa</body></html>', 'utf8');
    fs.writeFileSync(path.join(webDir, 'assets', 'app-abc123.js'), 'export const ok = true;', 'utf8');
    fs.writeFileSync(path.join(webDir, 'sw.js'), 'self.addEventListener("fetch", () => {});', 'utf8');
    fs.writeFileSync(path.join(dir, 'secret.txt'), 'top-secret', 'utf8');

    const app = createAppContext({
      dbPath: ':memory:',
      durableStorageDir: path.join(dir, 'durable'),
      masterKeyBuffer: Buffer.alloc(32, 32),
      masterKeyId: 'k1',
      mountAllowlistPath: makeAllowlist(dir),
      runnerCliPath,
      allowedOrigins: ['http://127.0.0.1:5173'],
      defaultEngineKind: 'coding',
      maxConcurrentContainers: 1,
    });
    const gateway = new HttpWsGateway({
      allowedOrigins: ['http://127.0.0.1:5173'],
      staticWebDir: webDir,
      services: {
        db: app.db,
        security: app.security,
        dots: app.dots,
        memory: app.memory,
        ownerProfile: app.ownerProfile,
        approvals: app.approvals,
        usage: app.usage,
        queue: app.queue,
        orchestrator: app.orchestrator,
        scheduler: app.scheduler,
        goals: app.goals,
        rooms: app.rooms,
        channels: app.channels,
        providers: app.providers,
        stopSession: async () => {},
        now: () => new Date(),
      },
    });
    const port = await gateway.listen(0, '127.0.0.1');
    const baseUrl = `http://127.0.0.1:${port}`;
    cleanupFns.push(async () => {
      await gateway.close();
      await app.shutdown();
    });

    const root = await fetch(`${baseUrl}/`);
    expect(root.status).toBe(200);
    expect(root.headers.get('cache-control')).toBe('no-cache');
    expect(await root.text()).toContain('yidot-spa');

    const asset = await fetch(`${baseUrl}/assets/app-abc123.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get('cache-control')).toContain('immutable');
    expect(asset.headers.get('content-type')).toContain('javascript');

    const sw = await fetch(`${baseUrl}/sw.js`);
    expect(sw.status).toBe(200);
    expect(sw.headers.get('cache-control')).toBe('no-cache');

    const spaRoute = await fetch(`${baseUrl}/settings`);
    expect(spaRoute.status).toBe(200);
    expect(await spaRoute.text()).toContain('yidot-spa');

    const missingApi = await fetch(`${baseUrl}/api/does-not-exist`);
    expect(missingApi.status).toBe(404);
    expect(((await missingApi.json()) as { code: string }).code).toBe('NOT_FOUND');

    const traversal = await fetch(`${baseUrl}/%2e%2e/secret.txt`);
    expect([403, 404]).toContain(traversal.status);
    expect(await traversal.text()).not.toContain('top-secret');
  });
});
