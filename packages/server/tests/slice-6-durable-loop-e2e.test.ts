import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { StructuredLogger } from '@yidot/core';
import {
  SessionSnapshotResponseSchema,
  SingleTurnResponseSchema,
  parseSessionId,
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

async function startMockAnthropic(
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

async function setupDurableApp(providerUrl: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yidot-s6-dur-'));
  const allowlistPath = path.join(dir, 'mount-allowlist.json');
  fs.writeFileSync(
    allowlistPath,
    JSON.stringify({ version: 1, allowedRoots: [], blockedPatterns: [], nonHomeReadOnly: true }),
    'utf8',
  );
  const logLines: string[] = [];
  const logStream = new Writable({
    write(chunk, _enc, cb) {
      logLines.push(chunk.toString('utf8'));
      cb();
    },
  });
  const logger = new StructuredLogger({ level: 'info', destination: logStream });

  const app = createAppContext({
    dbPath: path.join(dir, 'main.sqlite'),
    durableStorageDir: path.join(dir, 'durable'),
    masterKeyBuffer: Buffer.alloc(32, 91),
    masterKeyId: 'k1',
    mountAllowlistPath: allowlistPath,
    runnerCliPath,
    allowedOrigins: ['http://127.0.0.1:5173'],
    defaultEngineKind: 'durable',
    maxConcurrentContainers: 2,
    allowInsecureLoopbackProviders: true,
    logger,
  });
  const started = await app.start({ host: '127.0.0.1', port: 0 });
  const baseUrl = `http://127.0.0.1:${started.port}`;
  const wsUrl = `ws://127.0.0.1:${started.port}/api/ws`;
  cleanupFns.push(async () => {
    await app.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const reg = await reqJson(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    body: { username: 'alice', displayName: 'Alice', password: 'password-alice-123' },
  });
  const cookie = reg.setCookie!;
  const homeWsId = String((reg.json.homeWorkspace as { workspaceId: string }).workspaceId);

  if (providerUrl.length > 0) {
    const prov = await reqJson(`${baseUrl}/api/admin/providers`, {
      method: 'POST',
      cookie,
      body: {
        name: 'ant-dur',
        apiKind: 'anthropic-messages',
        baseUrl: providerUrl,
        defaultModel: 'claude-durable',
        apiKey: 'sk-super-secret-dur-key',
        isDefault: true,
      },
    });
    expect(prov.status).toBe(201);
  }

  return { app, baseUrl, wsUrl, cookie, homeWsId, logLines };
}

describe('Slice 6 P0-3 & P0-4: Durable real model execution, tools, streaming, idempotency & observability', () => {
  it('executes memory.search tool call inside Durable Harness, streams WS events, persists atomically, replays without re-calling provider, and logs safely', async () => {
    let providerCalls = 0;
    const providerUrl = await startMockAnthropic((_req, body, res) => {
      providerCalls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      if (providerCalls === 1) {
        res.end(
          JSON.stringify({
            stop_reason: 'tool_use',
            content: [
              { type: 'text', text: 'Looking up memory.' },
              { type: 'tool_use', id: 'dtu_1', name: 'memory.search', input: { query: 'launchcode' } },
            ],
            usage: { input_tokens: 18, output_tokens: 9 },
          }),
        );
        return;
      }
      const serialized = JSON.stringify(body.messages ?? []);
      expect(serialized).toContain('LAUNCH-9921');
      res.end(
        JSON.stringify({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Durable result: LAUNCH-9921' }],
          usage: { input_tokens: 24, output_tokens: 7 },
        }),
      );
    });

    const ctx = await setupDurableApp(providerUrl);
    await reqJson(`${ctx.baseUrl}/api/workspaces/${ctx.homeWsId}/memory`, {
      method: 'POST',
      cookie: ctx.cookie,
      body: { kind: 'fact', title: 'Launch Code', content: 'The secret launchcode is LAUNCH-9921.' },
    });

    const sess = await reqJson(`${ctx.baseUrl}/api/workspaces/${ctx.homeWsId}/sessions`, {
      method: 'POST',
      cookie: ctx.cookie,
      body: { title: 'Durable Tool E2E', engineKind: 'durable' },
    });
    const sessionId = String(sess.json.sessionId);

    const ws = new WebSocket(ctx.wsUrl, { headers: { origin: 'http://127.0.0.1:5173', cookie: ctx.cookie } });
    const events: Array<{ eventType: string; text?: string; toolName?: string; isError?: boolean }> = [];
    await new Promise<void>((resolve) => ws.once('open', () => resolve()));
    ws.on('message', (d) => {
      const frame = JSON.parse(d.toString()) as { event?: { eventType: string; text?: string; toolName?: string; isError?: boolean } };
      if (frame.event !== undefined) events.push(frame.event);
    });
    ws.send(JSON.stringify({ type: 'subscribe', sessionId }));
    await new Promise((r) => setTimeout(r, 30));

    // Concurrent identical requestId -> provider called only twice total (1 tool round + 1 answer)
    const [r1, r2] = await Promise.all([
      reqJson(`${ctx.baseUrl}/api/sessions/${sessionId}/messages`, {
        method: 'POST',
        cookie: ctx.cookie,
        body: { content: 'SECRET_PROMPT_MARKER find launchcode', requestId: 'dur-e2e-1' },
      }),
      reqJson(`${ctx.baseUrl}/api/sessions/${sessionId}/messages`, {
        method: 'POST',
        cookie: ctx.cookie,
        body: { content: 'SECRET_PROMPT_MARKER find launchcode', requestId: 'dur-e2e-1' },
      }),
    ]);

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const p1 = SingleTurnResponseSchema.parse(r1.json);
    const p2 = SingleTurnResponseSchema.parse(r2.json);
    expect(p1.status).toBe('completed');
    expect(p1.replyText).toBe('Durable result: LAUNCH-9921');
    expect(p2.replyText).toBe(p1.replyText);
    expect(p2.receiptId).toBe(p1.receiptId);
    expect(providerCalls).toBe(2);

    // Replay after eviction/restart -> still zero additional provider calls
    await ctx.app.durableBridge.evictSessions([parseSessionId(sessionId)]);
    const replay = await reqJson(`${ctx.baseUrl}/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      cookie: ctx.cookie,
      body: { content: 'SECRET_PROMPT_MARKER find launchcode', requestId: 'dur-e2e-1' },
    });
    expect(replay.status).toBe(200);
    expect(replay.json.replyText).toBe('Durable result: LAUNCH-9921');
    expect(providerCalls).toBe(2);

    // Conflicting payload -> 409 INPUT_CONFLICT, zero new messages
    const conflict = await reqJson(`${ctx.baseUrl}/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      cookie: ctx.cookie,
      body: { content: 'other prompt', requestId: 'dur-e2e-1' },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.json.code).toBe('INPUT_CONFLICT');

    await new Promise((r) => setTimeout(r, 40));
    ws.close();

    expect(events.some((e) => e.eventType === 'tool_use_start' && e.toolName === 'memory.search')).toBe(true);
    expect(events.some((e) => e.eventType === 'tool_use_end' && e.toolName === 'memory.search' && e.isError === false)).toBe(true);
    expect(events.some((e) => e.eventType === 'text_delta')).toBe(true);
    expect(events.some((e) => e.eventType === 'turn_finished')).toBe(true);

    const snap = SessionSnapshotResponseSchema.parse(
      (await reqJson(`${ctx.baseUrl}/api/sessions/${sessionId}/snapshot`, { cookie: ctx.cookie })).json,
    );
    expect(snap.messages.map((m) => m.senderKind)).toEqual(['user', 'dot']);
    expect(snap.messages[1]?.content).toBe('Durable result: LAUNCH-9921');

    const usageSummary = ctx.app.usage.summarize({ sessionId: parseSessionId(sessionId) });
    expect(usageSummary.inputTokens).toBe(42);
    expect(usageSummary.outputTokens).toBe(16);

    // Structured logging contains correlation fields and excludes secrets & raw prompt
    const joinedLogs = ctx.logLines.join('');
    expect(joinedLogs).toContain(sessionId);
    expect(joinedLogs).toContain('memory.search');
    expect(joinedLogs).toContain('dur-e2e-1');
    expect(joinedLogs).not.toContain('sk-super-secret-dur-key');
    expect(joinedLogs).not.toContain('SECRET_PROMPT_MARKER');
  });

  it('rejects provider 502 and Stop mid-flight honestly without persisting assistant messages', async () => {
    let mode: '502' | 'slow' = '502';
    let markStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const providerUrl = await startMockAnthropic((_req, _body, res) => {
      if (mode === '502') {
        res.writeHead(502, { 'content-type': 'text/plain' });
        res.end('durable upstream boom');
        return;
      }
      markStarted();
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ content: [{ type: 'text', text: 'SHOULD_NOT_SAVE' }], usage: { input_tokens: 1, output_tokens: 1 } }));
        }
      }, 5_000);
      res.once('close', () => clearTimeout(timer));
    });

    const ctx = await setupDurableApp(providerUrl);
    const sess = await reqJson(`${ctx.baseUrl}/api/workspaces/${ctx.homeWsId}/sessions`, {
      method: 'POST',
      cookie: ctx.cookie,
      body: { title: 'Durable Failure', engineKind: 'durable' },
    });
    const sessionId = String(sess.json.sessionId);

    const failRes = await reqJson(`${ctx.baseUrl}/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      cookie: ctx.cookie,
      body: { content: 'fail turn', requestId: 'dur-fail-1' },
    });
    expect(failRes.status).toBe(502);
    const afterFail = ctx.app.db.prepareCached(`SELECT COUNT(*) AS c FROM messages WHERE scope_id = ? AND sender_kind = 'dot'`).get(sessionId) as { c: number };
    expect(afterFail.c).toBe(0);

    // Stop mid-flight
    mode = 'slow';
    const turnPromise = reqJson(`${ctx.baseUrl}/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      cookie: ctx.cookie,
      body: { content: 'slow stop turn', requestId: 'dur-stop-1' },
    });
    await Promise.race([
      started,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('durable provider never called')), 1_500)),
    ]);
    const stopRes = await reqJson(`${ctx.baseUrl}/api/sessions/${sessionId}/stop`, { method: 'POST', cookie: ctx.cookie });
    expect(stopRes.status).toBe(200);
    const stoppedTurn = await turnPromise;
    expect(stoppedTurn.status).not.toBe(200);

    const dotRows = ctx.app.db.prepareCached(`SELECT COUNT(*) AS c FROM messages WHERE scope_id = ? AND sender_kind = 'dot'`).get(sessionId) as { c: number };
    expect(dotRows.c).toBe(0);
  });
});
