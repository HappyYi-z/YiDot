import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SessionSnapshotResponseSchema,
  SingleTurnResponseSchema,
  parseSessionId,
  parseWorkspaceId,
  toUtcIsoTimestamp,
} from '@yidot/protocol';
import { createAppContext } from '../src/app-context.js';
import { SessionQueue } from '../src/orchestration/session-queue.js';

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
  const p = path.join(dir, 'mount-allowlist.json');
  fs.writeFileSync(
    p,
    JSON.stringify({ version: 1, allowedRoots: [], blockedPatterns: [], nonHomeReadOnly: true }),
    'utf8',
  );
  return p;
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
  const raw = res.headers.get('set-cookie');
  return { status: res.status, json, setCookie: raw !== null ? (raw.split(';')[0] ?? null) : null };
}

async function startControlledProvider(
  handler: (req: http.IncomingMessage, body: Record<string, unknown>, res: http.ServerResponse) => void,
): Promise<string> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
      handler(req, body, res);
    });
  });
  cleanupFns.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('bad addr');
  return `http://127.0.0.1:${addr.port}`;
}

async function setupAdminWithProvider(providerUrl: string) {
  const dir = makeTempDir('yidot-5c-life-');
  const app = createAppContext({
    dbPath: path.join(dir, 'main.sqlite'),
    durableStorageDir: path.join(dir, 'durable'),
    masterKeyBuffer: Buffer.alloc(32, 61),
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

  const reg = await reqJson(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    body: { username: 'alice', displayName: 'Alice', password: 'password-alice-123' },
  });
  const cookie = reg.setCookie!;
  const homeWsId = String((reg.json.homeWorkspace as { workspaceId: string }).workspaceId);
  const dotId = String((reg.json.defaultDot as { dotId: string }).dotId);

  if (providerUrl.length > 0) {
    const prov = await reqJson(`${baseUrl}/api/admin/providers`, {
      method: 'POST',
      cookie,
      body: {
        name: 'ctrl-mock',
        apiKind: 'anthropic-messages',
        baseUrl: providerUrl,
        defaultModel: 'claude-mock',
        apiKey: 'sk-mock',
        isDefault: true,
      },
    });
    expect(prov.status).toBe(201);
  }

  return { app, baseUrl, cookie, homeWsId, dotId, dir };
}

describe('Slice 5C P0-1: SessionQueue quiesce barrier & real coding stop', () => {
  it('drains only tasks entered before quiesce without deadlocking queued tasks', async () => {
    const queue = new SessionQueue({ maxConcurrentContainers: 2 });
    const key = { workspaceId: parseWorkspaceId('ws-q'), sessionId: parseSessionId('s-q'), scope: 'session' as const };
    const events: string[] = [];
    let releaseT1: () => void = () => {};
    const t1Gate = new Promise<void>((resolve) => {
      releaseT1 = resolve;
    });

    const t1 = queue.enqueue(key, 'container', async () => {
      events.push('t1-start');
      await t1Gate;
      events.push('t1-end');
    });
    const t2 = queue.enqueue(key, 'container', async () => {
      events.push('t2-start');
      events.push('t2-end');
    });

    // Call quiesce while t1 is active and t2 is queued behind it.
    const quiescePromise = queue.quiesce(key);
    // t3 arrives after the barrier — must NOT deadlock quiesce and must NOT run until release.
    const t3 = queue.enqueue(key, 'container', async () => {
      events.push('t3-start');
    });

    releaseT1();
    const handle = await Promise.race([
      quiescePromise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('quiesce deadlocked')), 500)),
    ]);

    expect(events).toEqual(['t1-start', 't1-end', 't2-start', 't2-end']);
    await new Promise((r) => setTimeout(r, 20));
    expect(events).not.toContain('t3-start');

    handle.release();
    await Promise.all([t1, t2, t3]);
    expect(events).toEqual(['t1-start', 't1-end', 't2-start', 't2-end', 't3-start']);
  });

  it('POST /api/sessions/:id/stop aborts active coding fetch and cancels queued turns with zero dot messages', async () => {
    let providerCalls = 0;
    let firstAborted = false;
    let markStarted: () => void = () => {};
    const startedPromise = new Promise<void>((resolve) => {
      markStarted = resolve;
    });

    const providerUrl = await startControlledProvider((req, _body, res) => {
      providerCalls += 1;
      if (providerCalls === 1) {
        markStarted();
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ content: [{ type: 'text', text: 'SHOULD_NOT_COMPLETE' }], usage: { input_tokens: 1, output_tokens: 1 } }));
          }
        }, 5_000);
        res.once('close', () => {
          if (!res.writableEnded) firstAborted = true;
          clearTimeout(timer);
        });
        req.once('aborted', () => {
          firstAborted = true;
          clearTimeout(timer);
        });
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: 'QUEUED_SHOULD_NOT_RUN' }], usage: { input_tokens: 1, output_tokens: 1 } }));
    });

    const { app, baseUrl, cookie, homeWsId } = await setupAdminWithProvider(providerUrl);
    const sessRes = await reqJson(`${baseUrl}/api/workspaces/${homeWsId}/sessions`, {
      method: 'POST',
      cookie,
      body: { title: 'Stoppable', engineKind: 'coding' },
    });
    const sessionId = String(sessRes.json.sessionId);

    const turn1Promise = reqJson(`${baseUrl}/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      cookie,
      body: { content: 'slow turn 1', requestId: 'stop-1' },
    });
    await Promise.race([
      startedPromise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('provider never called')), 4_000)),
    ]);

    const turn2Promise = reqJson(`${baseUrl}/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      cookie,
      body: { content: 'queued turn 2', requestId: 'stop-2' },
    });
    await new Promise((r) => setTimeout(r, 30));

    const stopRes = await Promise.race([
      reqJson(`${baseUrl}/api/sessions/${sessionId}/stop`, { method: 'POST', cookie }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('stop deadlocked')), 2_000)),
    ]);
    expect(stopRes.status).toBe(200);
    expect(stopRes.json.stopped).toBe(true);

    const [t1, t2] = await Promise.all([turn1Promise, turn2Promise]);
    expect(t1.status).not.toBe(200);
    expect(t2.status).not.toBe(200);
    const deadline = Date.now() + 500;
    while (!firstAborted && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(firstAborted).toBe(true);
    expect(providerCalls).toBe(1);

    const msgCount = app.db
      .prepareCached(`SELECT COUNT(*) AS c FROM messages WHERE scope_kind = 'session' AND scope_id = ?`)
      .get(sessionId) as { c: number };
    expect(msgCount.c).toBe(0);
  });
});

describe('Slice 5C P0-2 & P1-8: Idempotency atomicity & zero fake durable assistant text', () => {
  it('coding turn leaves 0 dangling messages on failure, retries cleanly, replays once, rejects conflict, and coalesces concurrent identical requests', async () => {
    let calls = 0;
    const providerUrl = await startControlledProvider((_req, body, res) => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(502, { 'content-type': 'text/plain' });
        res.end('upstream boom');
        return;
      }
      setTimeout(() => {
        const msg = (body.messages as Array<{ content?: string }> | undefined)?.[0]?.content ?? '';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ content: [{ type: 'text', text: `ok-${calls}:${msg}` }], usage: { input_tokens: 5, output_tokens: 3 } }));
      }, 40);
    });

    const { app, baseUrl, cookie, homeWsId } = await setupAdminWithProvider(providerUrl);
    const sess = await reqJson(`${baseUrl}/api/workspaces/${homeWsId}/sessions`, {
      method: 'POST',
      cookie,
      body: { title: 'Atomic', engineKind: 'coding' },
    });
    const sessionId = String(sess.json.sessionId);

    const fail1 = await reqJson(`${baseUrl}/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      cookie,
      body: { content: 'retry me', requestId: 'cod-atom-1' },
    });
    expect(fail1.status).toBe(502);
    const afterFail = app.db.prepareCached(`SELECT COUNT(*) AS c FROM messages WHERE scope_id = ?`).get(sessionId) as { c: number };
    expect(afterFail.c).toBe(0);

    // Concurrent retry with identical requestId -> provider called ONCE, 2 rows total (1 user + 1 dot)
    const [r1, r2] = await Promise.all([
      reqJson(`${baseUrl}/api/sessions/${sessionId}/messages`, {
        method: 'POST',
        cookie,
        body: { content: 'retry me', requestId: 'cod-atom-1' },
      }),
      reqJson(`${baseUrl}/api/sessions/${sessionId}/messages`, {
        method: 'POST',
        cookie,
        body: { content: 'retry me', requestId: 'cod-atom-1' },
      }),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r1.json.turnId).toBe(r2.json.turnId);
    expect(calls).toBe(2);

    const rowsAfterOk = app.db.prepareCached(`SELECT sender_kind FROM messages WHERE scope_id = ? ORDER BY created_at ASC`).all(sessionId) as Array<{ sender_kind: string }>;
    expect(rowsAfterOk.map((r) => r.sender_kind)).toEqual(['user', 'dot']);

    // Conflict with same requestId & different content -> 409, zero new rows
    const conflict = await reqJson(`${baseUrl}/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      cookie,
      body: { content: 'tampered', requestId: 'cod-atom-1' },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.json.code).toBe('IDEMPOTENCY_CONFLICT');
    const afterConflict = app.db.prepareCached(`SELECT COUNT(*) AS c FROM messages WHERE scope_id = ?`).get(sessionId) as { c: number };
    expect(afterConflict.c).toBe(2);
  });

  it('durable turn executes real model reply, stays idempotent on replay/conflict/concurrency, and rejects missing provider honestly', async () => {
    let calls = 0;
    const providerUrl = await startControlledProvider((_req, _body, res) => {
      calls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: `durable-ok-${calls}` }], usage: { input_tokens: 7, output_tokens: 3 } }));
    });
    const { app, baseUrl, cookie, homeWsId } = await setupAdminWithProvider(providerUrl);
    const sess = await reqJson(`${baseUrl}/api/workspaces/${homeWsId}/sessions`, {
      method: 'POST',
      cookie,
      body: { title: 'Durable Honest', engineKind: 'durable' },
    });
    const sessionId = String(sess.json.sessionId);

    const [d1, d2] = await Promise.all([
      reqJson(`${baseUrl}/api/sessions/${sessionId}/messages`, {
        method: 'POST',
        cookie,
        body: { content: 'durable job', requestId: 'dur-honest-1' },
      }),
      reqJson(`${baseUrl}/api/sessions/${sessionId}/messages`, {
        method: 'POST',
        cookie,
        body: { content: 'durable job', requestId: 'dur-honest-1' },
      }),
    ]);
    expect(d1.status).toBe(200);
    expect(d2.status).toBe(200);
    const parsed1 = SingleTurnResponseSchema.parse(d1.json);
    const parsed2 = SingleTurnResponseSchema.parse(d2.json);
    expect(parsed1.status).toBe('completed');
    expect(parsed1.replyText).toBe('durable-ok-1');
    expect(parsed2.replyText).toBe('durable-ok-1');
    expect(parsed2.receiptId).toBe(parsed1.receiptId);
    expect(calls).toBe(1);

    // Replay again
    const replay = await reqJson(`${baseUrl}/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      cookie,
      body: { content: 'durable job', requestId: 'dur-honest-1' },
    });
    expect(replay.status).toBe(200);
    expect(replay.json.replyText).toBe('durable-ok-1');
    expect(calls).toBe(1);

    // Conflict with different content -> 409 INPUT_CONFLICT, ZERO message pollution
    const conflict = await reqJson(`${baseUrl}/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      cookie,
      body: { content: 'different job', requestId: 'dur-honest-1' },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.json.code).toBe('INPUT_CONFLICT');

    const msgs = app.db.prepareCached(`SELECT sender_kind, content FROM messages WHERE scope_id = ? ORDER BY created_at ASC, id ASC`).all(sessionId) as Array<{ sender_kind: string; content: string }>;
    expect(msgs).toEqual([
      { sender_kind: 'user', content: 'durable job' },
      { sender_kind: 'dot', content: 'durable-ok-1' },
    ]);

    // Missing provider fails honestly with 400 and zero messages
    const noProv = await setupAdminWithProvider('');
    const npSess = await reqJson(`${noProv.baseUrl}/api/workspaces/${noProv.homeWsId}/sessions`, {
      method: 'POST',
      cookie: noProv.cookie,
      body: { title: 'No Provider', engineKind: 'durable' },
    });
    const npRes = await reqJson(`${noProv.baseUrl}/api/sessions/${String(npSess.json.sessionId)}/messages`, {
      method: 'POST',
      cookie: noProv.cookie,
      body: { content: 'should fail', requestId: 'dur-np-1' },
    });
    expect(npRes.status).toBe(400);
  });
});

describe('Slice 5C P1-6, P1-7, P1-9: latest message windows, isolated schedule execution, and workflow/tools prompt plan', () => {
  it('returns latest 200 session messages and latest 100 room messages in ascending order', async () => {
    const { app, baseUrl, cookie, homeWsId } = await setupAdminWithProvider('');
    const sess = await reqJson(`${baseUrl}/api/workspaces/${homeWsId}/sessions`, {
      method: 'POST',
      cookie,
      body: { title: 'Long Session', engineKind: 'coding' },
    });
    const sessionId = String(sess.json.sessionId);
    const room = await reqJson(`${baseUrl}/api/rooms`, {
      method: 'POST',
      cookie,
      body: { workspaceId: homeWsId, name: 'Long Room' },
    });
    const roomId = String(room.json.roomId);

    const baseMs = Date.parse('2026-12-20T00:00:00.000Z');
    app.db.transaction(() => {
      for (let i = 1; i <= 230; i++) {
        app.db.prepareCached(
          `INSERT INTO messages(id, scope_kind, scope_id, sender_kind, sender_id, sender_name, content, created_at)
           VALUES (?, 'session', ?, 'user', 'u', 'Alice', ?, ?)`,
        ).run(`smsg_${String(i).padStart(4, '0')}`, sessionId, `msg-${i}`, toUtcIsoTimestamp(new Date(baseMs + i * 1000)));
      }
      for (let i = 1; i <= 120; i++) {
        app.db.prepareCached(
          `INSERT INTO messages(id, scope_kind, scope_id, sender_kind, sender_id, sender_name, content, created_at)
           VALUES (?, 'room', ?, 'user', 'u', 'Alice', ?, ?)`,
        ).run(`rmsg_${String(i).padStart(4, '0')}`, roomId, `room-${i}`, toUtcIsoTimestamp(new Date(baseMs + i * 1000)));
      }
    }, 'immediate');

    const snap = SessionSnapshotResponseSchema.parse(
      (await reqJson(`${baseUrl}/api/sessions/${sessionId}/snapshot`, { cookie })).json,
    );
    expect(snap.messages).toHaveLength(200);
    expect(snap.messages[0]?.content).toBe('msg-31');
    expect(snap.messages[199]?.content).toBe('msg-230');

    const roomMsgs = (await reqJson(`${baseUrl}/api/rooms/${roomId}/messages`, { cookie })).json.messages as Array<{ content: string }>;
    expect(roomMsgs).toHaveLength(100);
    expect(roomMsgs[0]?.content).toBe('room-21');
    expect(roomMsgs[99]?.content).toBe('room-120');
  });

  it('executes isolated schedules against an isolated session, fails honestly without provider, and rejects session mode missing sessionId', async () => {
    const promptsSeen: string[] = [];
    const providerUrl = await startControlledProvider((_req, body, res) => {
      const m = (body.messages as Array<{ content?: string }> | undefined)?.[0]?.content ?? '';
      promptsSeen.push(m);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: `sched-ok:${m}` }], usage: { input_tokens: 4, output_tokens: 2 } }));
    });

    const okCtx = await setupAdminWithProvider(providerUrl);
    const badSched = await reqJson(`${okCtx.baseUrl}/api/schedules`, {
      method: 'POST',
      cookie: okCtx.cookie,
      body: { workspaceId: okCtx.homeWsId, kind: 'once', spec: toUtcIsoTimestamp(new Date(Date.now() - 1000)), contextMode: 'session', prompt: 'missing session' },
    });
    expect(badSched.status).toBe(400);

    const isoSched = await reqJson(`${okCtx.baseUrl}/api/schedules`, {
      method: 'POST',
      cookie: okCtx.cookie,
      body: { workspaceId: okCtx.homeWsId, kind: 'once', spec: toUtcIsoTimestamp(new Date(Date.now() - 1000)), contextMode: 'isolated', prompt: 'isolated ping' },
    });
    expect(isoSched.status).toBe(201);
    await okCtx.app.scheduler.tick();
    expect(promptsSeen).toEqual(['isolated ping']);
    const runs = (await reqJson(`${okCtx.baseUrl}/api/schedules/${String(isoSched.json.scheduleId)}/runs`, { cookie: okCtx.cookie })).json.runs as Array<{ status: string }>;
    expect(runs[0]?.status).toBe('completed');

    // Without provider configured -> run MUST fail honestly, NOT complete
    const noProvCtx = await setupAdminWithProvider('');
    const failSched = await reqJson(`${noProvCtx.baseUrl}/api/schedules`, {
      method: 'POST',
      cookie: noProvCtx.cookie,
      body: { workspaceId: noProvCtx.homeWsId, kind: 'once', spec: toUtcIsoTimestamp(new Date(Date.now() - 1000)), contextMode: 'isolated', prompt: 'should fail' },
    });
    expect(failSched.status).toBe(201);
    await noProvCtx.app.scheduler.tick();
    const failRuns = (await reqJson(`${noProvCtx.baseUrl}/api/schedules/${String(failSched.json.scheduleId)}/runs`, { cookie: noProvCtx.cookie })).json.runs as Array<{ status: string; errorText: string | null }>;
    expect(failRuns[0]?.status).toBe('failed');
    expect(failRuns[0]?.errorText).toBeTruthy();
  });

  it('includes dot.workflow and dot.tools in PromptPlan, promptHash, estimatedTokens, and systemPrompt', async () => {
    let seenSystem = '';
    const providerUrl = await startControlledProvider((_req, body, res) => {
      seenSystem = String(body.system ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: 'sys-checked' }], usage: { input_tokens: 4, output_tokens: 2 } }));
    });
    const { baseUrl, cookie, homeWsId, dotId } = await setupAdminWithProvider(providerUrl);
    const sess = await reqJson(`${baseUrl}/api/workspaces/${homeWsId}/sessions`, {
      method: 'POST',
      cookie,
      body: { title: 'PromptCheck', engineKind: 'coding' },
    });
    const sessionId = String(sess.json.sessionId);

    const before = SessionSnapshotResponseSchema.parse(
      (await reqJson(`${baseUrl}/api/sessions/${sessionId}/snapshot`, { cookie })).json,
    );

    const patch = await reqJson(`${baseUrl}/api/dots/${dotId}`, {
      method: 'PATCH',
      cookie,
      body: {
        prompts: {
          identity: 'You are YiDot.',
          soul: 'Direct and precise.',
          workflow: 'WORKFLOW_SENTINEL_5C: always verify.',
          tools: 'TOOLS_SENTINEL_5C: prefer read-only probes.',
        },
      },
    });
    expect(patch.status).toBe(200);

    const after = SessionSnapshotResponseSchema.parse(
      (await reqJson(`${baseUrl}/api/sessions/${sessionId}/snapshot`, { cookie })).json,
    );
    expect(after.preview.promptHash).not.toBe(before.preview.promptHash);
    expect(after.preview.expectedConfigFingerprint).not.toBe(before.preview.expectedConfigFingerprint);
    expect(after.preview.estimatedStartupTokens).toBeGreaterThan(before.preview.estimatedStartupTokens);

    const turn = await reqJson(`${baseUrl}/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      cookie,
      body: { content: 'hi', requestId: 'wf-tools-1' },
    });
    expect(turn.status).toBe(200);
    expect(seenSystem).toContain('WORKFLOW_SENTINEL_5C');
    expect(seenSystem).toContain('TOOLS_SENTINEL_5C');
  });
});
