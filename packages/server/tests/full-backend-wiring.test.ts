import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { parseSessionId, toUtcIsoTimestamp } from '@yidot/protocol';
import { createAppContext } from '../src/app-context.js';
import { MockChannelAdapter } from '../src/channels/mock-adapter.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const runnerCliPath = path.resolve(testDir, '../../runner-coding/dist/cli.js');

const cleanupFns: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop();
    if (fn !== undefined) await fn();
  }
});

async function startMockProvider(
  handler: (req: http.IncomingMessage, body: Record<string, unknown>, res: http.ServerResponse) => void,
): Promise<string> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      handler(req, body, res);
    });
  });
  cleanupFns.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('Unexpected address');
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
  const rawSetCookie = res.headers.get('set-cookie');
  return { status: res.status, json, setCookie: rawSetCookie !== null ? (rawSetCookie.split(';')[0] ?? null) : null };
}

describe('Slice 5A Full Backend Real Wiring E2E', () => {
  it('wires coding+Anthropic+WS streaming, durable+L5 idempotency+StopOnly, channel round-trip, and scheduler->Goal lease', async () => {
    let seenAnthropicKey = '';
    const anthropicUrl = await startMockProvider((req, body, res) => {
      seenAnthropicKey = String(req.headers['x-api-key'] ?? '');
      const messages = (body.messages ?? []) as Array<{ content?: string }>;
      const prompt = messages[0]?.content ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          content: [{ type: 'text', text: `Live Anthropic: ${prompt}` }],
          usage: { input_tokens: 21, output_tokens: 9, cache_read_input_tokens: 4 },
        }),
      );
    });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yidot-5a-'));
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
      masterKeyBuffer: Buffer.alloc(32, 42),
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

    cleanupFns.push(async () => {
      await app.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    // 1. Register admin & configure real Anthropic mock provider via HTTP
    const reg = await reqJson(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      body: { username: 'alice', displayName: 'Alice', password: 'password-12345' },
    });
    expect(reg.status).toBe(201);
    const cookie = reg.setCookie!;
    const homeWsId = String((reg.json.homeWorkspace as { workspaceId: string }).workspaceId);
    const adminUserId = String((reg.json.user as { userId: string }).userId);

    const provRes = await reqJson(`${baseUrl}/api/admin/providers`, {
      method: 'POST',
      cookie,
      body: {
        name: 'ant-live',
        apiKind: 'anthropic-messages',
        baseUrl: anthropicUrl,
        defaultModel: 'claude-live',
        apiKey: 'sk-ant-real-wiring',
        isDefault: true,
      },
    });
    expect(provRes.status).toBe(201);
    const listProv = await reqJson(`${baseUrl}/api/admin/providers`, { cookie });
    expect(listProv.status).toBe(200);
    expect((listProv.json.providers as unknown[]).length).toBe(1);

    // Switch Home Workspace to host mode so runner-coding subprocess runs without Docker
    const patchWs = await reqJson(`${baseUrl}/api/workspaces/${homeWsId}`, {
      method: 'PATCH',
      cookie,
      body: { executionMode: 'host' },
    });
    expect(patchWs.status).toBe(200);

    // 2. Coding session -> real subprocess -> HostModelProxy -> mock Anthropic -> live WS StreamEvent
    const codingSessRes = await reqJson(`${baseUrl}/api/workspaces/${homeWsId}/sessions`, {
      method: 'POST',
      cookie,
      body: { title: 'Coding Live', engineKind: 'coding' },
    });
    expect(codingSessRes.status).toBe(201);
    const codingSessionId = String(codingSessRes.json.sessionId);

    const ws = new WebSocket(wsUrl, { headers: { origin: 'http://127.0.0.1:5173', cookie } });
    const wsFrames: Array<{ type?: string; seq?: number; event?: { eventType: string; text?: string } }> = [];
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', (err) => reject(err));
    });
    ws.on('message', (data) => {
      wsFrames.push(JSON.parse(data.toString()) as { type?: string; seq?: number; event?: { eventType: string; text?: string } });
    });
    ws.send(JSON.stringify({ type: 'subscribe', sessionId: codingSessionId }));
    await new Promise((r) => setTimeout(r, 30));

    const codingTurn = await reqJson(`${baseUrl}/api/sessions/${codingSessionId}/messages`, {
      method: 'POST',
      cookie,
      body: { content: 'ping live', requestId: 'cod-req-1' },
    });
    expect(codingTurn.status).toBe(200);
    expect(seenAnthropicKey).toBe('sk-ant-real-wiring');
    expect(String(codingTurn.json.replyText)).toBe('Live Anthropic: ping live');

    await new Promise((r) => setTimeout(r, 40));
    const streamedEvents = wsFrames.filter((f) => f.event !== undefined);
    expect(streamedEvents.some((f) => f.event?.eventType === 'text_delta')).toBe(true);
    expect(streamedEvents.some((f) => f.event?.eventType === 'turn_finished')).toBe(true);
    const seqs = streamedEvents.map((f) => f.seq ?? 0);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    ws.close();

    const usageSummary = app.usage.summarize({ sessionId: parseSessionId(codingSessionId) });
    expect(usageSummary.totalRuns).toBe(1);
    expect(usageSummary.inputTokens).toBe(21);
    expect(usageSummary.outputTokens).toBe(9);
    expect(usageSummary.unpricedRuns).toBe(1);

    // 3. Durable session -> real L5 DurableSessionManager + idempotency + 409 INPUT_CONFLICT + StopOnly
    const durSessRes = await reqJson(`${baseUrl}/api/workspaces/${homeWsId}/sessions`, {
      method: 'POST',
      cookie,
      body: { title: 'Durable Live', engineKind: 'durable' },
    });
    expect(durSessRes.status).toBe(201);
    const durableSessionId = String(durSessRes.json.sessionId);

    const dur1 = await reqJson(`${baseUrl}/api/sessions/${durableSessionId}/messages`, {
      method: 'POST',
      cookie,
      body: { content: 'hello durable', requestId: 'dur-req-1' },
    });
    expect(dur1.status).toBe(200);
    expect(dur1.json.engineKind).toBe('durable');
    expect(fs.existsSync(path.join(durableDir, `${durableSessionId}.sqlite`))).toBe(true);

    // Same requestId + same payload -> idempotent replay
    const durReplay = await reqJson(`${baseUrl}/api/sessions/${durableSessionId}/messages`, {
      method: 'POST',
      cookie,
      body: { content: 'hello durable', requestId: 'dur-req-1' },
    });
    expect(durReplay.status).toBe(200);
    expect(durReplay.json.receiptId).toBe(dur1.json.receiptId);

    // Same requestId + different payload -> 409 INPUT_CONFLICT
    const durConflict = await reqJson(`${baseUrl}/api/sessions/${durableSessionId}/messages`, {
      method: 'POST',
      cookie,
      body: { content: 'tampered payload', requestId: 'dur-req-1' },
    });
    expect(durConflict.status).toBe(409);
    expect(durConflict.json.code).toBe('INPUT_CONFLICT');

    // 4. Channel inbound -> TurnOrchestrator -> outbound reply via MockChannelAdapter
    const adapter = new MockChannelAdapter('mock-wire');
    app.channels.registerAdapter(adapter);
    await app.channels.connectAll();
    const adminPrincipal = app.security.authenticateCookie(cookie, 'http');
    const account = app.channels.registerAccount(adminPrincipal, {
      provider: 'mock-wire',
      displayName: 'WireBot',
      credentials: { token: 'tok' },
    });
    app.channels.bindChannel(adminPrincipal, {
      channelAccountId: account.channelAccountId,
      externalAddress: 'dm:alice',
      workspaceId: homeWsId as Parameters<typeof app.channels.bindChannel>[1]['workspaceId'],
      sessionId: parseSessionId(codingSessionId),
      routingMode: 'single_session',
      activationMode: 'always',
      audienceMode: 'everyone',
    });
    await adapter.simulateInbound({
      provider: 'mock-wire',
      channelAccountId: account.channelAccountId,
      externalAddress: 'dm:alice',
      externalMessageId: 'ch-msg-1',
      senderExternalId: 'alice-ext',
      senderDisplayName: 'Alice',
      isGroupChat: false,
      mentionedBot: true,
      text: 'from channel',
      timestamp: toUtcIsoTimestamp(),
    });
    const outboxStats = await app.channels.relayPendingOutbox();
    expect(outboxStats.delivered).toBe(1);
    expect(adapter.sentEnvelopes[0]?.text).toBe('Live Anthropic: from channel');

    // 5. Scheduler -> real GoalEngine lease verification increments runsUsed from 0 to 1
    const goalRes = await reqJson(`${baseUrl}/api/goals`, {
      method: 'POST',
      cookie,
      body: { workspaceId: homeWsId, objective: 'Run on lease', criteria: ['ok'], budgetMaxRuns: 3 },
    });
    expect(goalRes.status).toBe(201);
    const goalId = String(goalRes.json.goalId);
    const dueSpec = toUtcIsoTimestamp(new Date(Date.now() - 1_000));
    const schRes = await reqJson(`${baseUrl}/api/schedules`, {
      method: 'POST',
      cookie,
      body: { workspaceId: homeWsId, goalId, kind: 'once', spec: dueSpec, contextMode: 'isolated', prompt: 'tick goal' },
    });
    expect(schRes.status).toBe(201);
    await app.scheduler.tick();
    const goalRow = app.db.prepareCached('SELECT runs_used FROM goals WHERE id = ?').get(goalId) as { runs_used: number };
    expect(goalRow.runs_used).toBe(1);

    // 6. Disabled user -> StopOnly stops real durable session
    app.db.prepareCached(`UPDATE users SET status = 'disabled' WHERE id = ?`).run(adminUserId);
    const stopRes = await reqJson(`${baseUrl}/api/sessions/${durableSessionId}/stop`, {
      method: 'POST',
      cookie,
    });
    expect(stopRes.status).toBe(200);
    expect(stopRes.json.stopped).toBe(true);
  });
});
