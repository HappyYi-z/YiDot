import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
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

function makeTempConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yidot-app-'));
  const allowlistPath = path.join(dir, 'mount-allowlist.json');
  fs.writeFileSync(
    allowlistPath,
    JSON.stringify({ version: 1, allowedRoots: [], blockedPatterns: [], nonHomeReadOnly: true }),
    'utf8',
  );
  return {
    dir,
    config: {
      dbPath: ':memory:',
      durableStorageDir: path.join(dir, 'durable'),
      masterKeyBuffer: Buffer.alloc(32, 21),
      masterKeyId: 'k1',
      mountAllowlistPath: allowlistPath,
      runnerCliPath,
      allowedOrigins: ['http://127.0.0.1:5173'],
      defaultEngineKind: 'coding' as const,
      maxConcurrentContainers: 2,
    },
  };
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
  return { status: res.status, json, setCookie: rawSetCookie !== null ? (rawSetCookie.split(';')[0] ?? null) : null };
}

function wsAttempt(url: string, headers: Record<string, string>): Promise<{ ok: true; ws: WebSocket } | { ok: false; statusCode: number }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    ws.once('open', () => resolve({ ok: true, ws }));
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      resolve({ ok: false, statusCode: res.statusCode ?? 0 });
    });
    ws.once('error', () => {
      // handled by unexpected-response
    });
  });
}

describe('L1 AppContext, canonical HTTP/WS CSWSH gateway, and 5-phase shutdown', () => {
  it('cold-starts under 500ms, bootstraps first admin user, enforces ACL/StopOnly/CSWSH, streams monotonic seq, and shuts down idempotently in 5 phases', async () => {
    const { dir, config } = makeTempConfig();
    const startMs = performance.now();
    const app = createAppContext(config);
    const port = await app.gateway.listen(0, '127.0.0.1');
    const coldStartMs = performance.now() - startMs;
    expect(coldStartMs).toBeLessThan(500);

    const baseUrl = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/api/ws`;
    cleanupFns.push(async () => {
      await app.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    // 1. Register first user (becomes admin + default Dot + Home Workspace, 0 empty sessions)
    const regAdmin = await reqJson(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      body: { username: 'alice', displayName: 'Alice', password: 'strong-password-123' },
    });
    expect(regAdmin.status).toBe(201);
    expect(regAdmin.setCookie).toBeTruthy();
    const adminCookie = regAdmin.setCookie!;
    const adminUserId = String((regAdmin.json.user as { userId: string }).userId);
    const homeWsId = String((regAdmin.json.homeWorkspace as { workspaceId: string }).workspaceId);
    const defaultDotId = String((regAdmin.json.defaultDot as { dotId: string }).dotId);

    const me = await reqJson(`${baseUrl}/api/auth/me`, { cookie: adminCookie });
    expect(me.status).toBe(200);
    expect(me.json.role).toBe('admin');

    // Register second user (member)
    const regBob = await reqJson(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      body: { username: 'bob', displayName: 'Bob', password: 'bob-password-123' },
    });
    expect(regBob.status).toBe(201);
    const bobCookie = regBob.setCookie!;
    expect((regBob.json.user as { role: string }).role).toBe('member');

    // 2. Home workspace immutability (403) and cross-user isolation (404)
    const delHome = await reqJson(`${baseUrl}/api/workspaces/${homeWsId}`, {
      method: 'DELETE',
      cookie: adminCookie,
    });
    expect(delHome.status).toBe(403);
    expect(delHome.json.code).toBe('HOME_WORKSPACE_IMMUTABLE');

    const crossWs = await reqJson(`${baseUrl}/api/workspaces/${homeWsId}`, { cookie: bobCookie });
    expect(crossWs.status).toBe(404);

    // 3. Create session explicitly + warm snapshot latency P95 < 20ms
    const createdSess = await reqJson(`${baseUrl}/api/workspaces/${homeWsId}/sessions`, {
      method: 'POST',
      cookie: adminCookie,
      body: { title: 'Main Session', engineKind: 'coding' },
    });
    expect(createdSess.status).toBe(201);
    const sessionId = String(createdSess.json.sessionId);

    const latencies: number[] = [];
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      const s = await reqJson(`${baseUrl}/api/sessions/${sessionId}/snapshot`, { cookie: adminCookie });
      latencies.push(performance.now() - t0);
      expect(s.status).toBe(200);
    }
    latencies.sort((a, b) => a - b);
    expect(latencies[18]!).toBeLessThan(20);

    // 4. Canonical Memory, Schedule, Goal, Room, and Handoff routes
    const memCreate = await reqJson(`${baseUrl}/api/workspaces/${homeWsId}/memory`, {
      method: 'POST',
      cookie: adminCookie,
      body: { kind: 'fact', title: 'Engine', content: 'node:sqlite storage engine' },
    });
    expect(memCreate.status).toBe(201);
    const memId = String(memCreate.json.memoryId);

    const memConflict = await reqJson(`${baseUrl}/api/workspaces/${homeWsId}/memory/${memId}`, {
      method: 'PATCH',
      cookie: adminCookie,
      body: { expectedRevision: 99, content: 'stale' },
    });
    expect(memConflict.status).toBe(409);

    const sch = await reqJson(`${baseUrl}/api/schedules`, {
      method: 'POST',
      cookie: adminCookie,
      body: { workspaceId: homeWsId, kind: 'cron', spec: '0 9 * * *', contextMode: 'isolated', prompt: 'daily' },
    });
    expect(sch.status).toBe(201);

    const goal = await reqJson(`${baseUrl}/api/goals`, {
      method: 'POST',
      cookie: adminCookie,
      body: { workspaceId: homeWsId, objective: 'Ship YiDot', criteria: ['green'], budgetMaxRuns: 5 },
    });
    expect(goal.status).toBe(201);
    const goalPaused = await reqJson(`${baseUrl}/api/goals/${String(goal.json.goalId)}/pause`, {
      method: 'POST',
      cookie: adminCookie,
      body: { expectedRevision: 1 },
    });
    expect(goalPaused.status).toBe(200);
    expect(goalPaused.json.state).toBe('paused');

    const room = await reqJson(`${baseUrl}/api/rooms`, {
      method: 'POST',
      cookie: adminCookie,
      body: { workspaceId: homeWsId, name: 'Ops' },
    });
    expect(room.status).toBe(201);
    const handoff = await reqJson(`${baseUrl}/api/rooms/${String(room.json.roomId)}/handoffs`, {
      method: 'POST',
      cookie: adminCookie,
      body: { targetDotId: defaultDotId, allowedTools: ['memory.search'], maxCalls: 2, expiresAt: '2026-12-30T00:00:00.000Z' },
    });
    expect(handoff.status).toBe(201);

    // 5. WebSocket CSWSH Origin enforcement + monotonic StreamEvent seq
    const noOrigin = await wsAttempt(wsUrl, { cookie: adminCookie });
    expect(noOrigin.ok).toBe(false);
    if (!noOrigin.ok) expect(noOrigin.statusCode).toBe(403);

    const evilOrigin = await wsAttempt(wsUrl, { origin: 'https://evil.example', cookie: adminCookie });
    expect(evilOrigin.ok).toBe(false);
    if (!evilOrigin.ok) expect(evilOrigin.statusCode).toBe(403);

    const badCookie = await wsAttempt(wsUrl, { origin: 'http://127.0.0.1:5173' });
    expect(badCookie.ok).toBe(false);
    if (!badCookie.ok) expect(badCookie.statusCode).toBe(401);

    const goodWs = await wsAttempt(wsUrl, { origin: 'http://127.0.0.1:5173', cookie: adminCookie });
    expect(goodWs.ok).toBe(true);
    if (goodWs.ok) {
      const received: Array<{ type?: string; seq?: number; event?: { eventType: string } }> = [];
      goodWs.ws.on('message', (data) => {
        received.push(JSON.parse(data.toString()) as { type?: string; seq?: number; event?: { eventType: string } });
      });
      goodWs.ws.send(JSON.stringify({ type: 'subscribe', sessionId }));
      await new Promise((r) => setTimeout(r, 30));

      app.gateway.broadcastStreamEvent(adminUserId as Parameters<typeof app.gateway.broadcastStreamEvent>[0], {
        scope: 'main',
        displayLevel: 'primary',
        sessionId,
        turnId: 't-1',
        eventType: 'text_delta',
        text: 'hello',
      });
      app.gateway.broadcastStreamEvent(adminUserId as Parameters<typeof app.gateway.broadcastStreamEvent>[0], {
        scope: 'main',
        displayLevel: 'primary',
        sessionId,
        turnId: 't-1',
        eventType: 'turn_finished',
        finalizationReason: 'completed',
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(received.some((r) => r.type === 'subscribed')).toBe(true);
      expect(received.filter((r) => r.seq !== undefined).map((r) => r.seq)).toEqual([1, 2]);
      goodWs.ws.close();
    }

    // 6. Disabled user blocked from normal writes (401) but allowed StopOnly /stop (INV-L6-08)
    app.db.prepareCached(`UPDATE users SET status = 'disabled' WHERE id = ?`).run(adminUserId);
    const blockedMsg = await reqJson(`${baseUrl}/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      cookie: adminCookie,
      body: { content: 'blocked', requestId: 'r-disabled' },
    });
    expect(blockedMsg.status).toBe(401);
    const allowedStop = await reqJson(`${baseUrl}/api/sessions/${sessionId}/stop`, {
      method: 'POST',
      cookie: adminCookie,
    });
    expect(allowedStop.status).toBe(200);
    expect(allowedStop.json.stopped).toBe(true);

    // 7. Idempotent 5-phase reverse-order shutdown
    const [p1, p2] = await Promise.all([app.shutdown(), app.shutdown()]);
    expect(p1).toEqual([
      'pause_inbound',
      'drain_scheduler',
      'stop_runtimes',
      'flush_telemetry',
      'zeroize_and_close_db',
    ]);
    expect(p2).toEqual(p1);
    expect(app.db.isClosed).toBe(true);
  });
});
