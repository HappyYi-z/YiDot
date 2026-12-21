import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ApprovalDecisionResponseSchema,
  ApprovalListResponseSchema,
  AuthMeResponseSchema,
  SessionListResponseSchema,
  SessionSnapshotResponseSchema,
  SingleTurnResponseSchema,
  parseSessionId,
  parseUserId,
  toUtcIsoTimestamp,
} from '@yidot/protocol';
import { createAppContext } from '../src/app-context.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const runnerCliPath = path.resolve(testDir, '../../runner-coding/dist/cli.js');
const webDistDir = path.resolve(testDir, '../../web/dist/app');
const webPublicDir = path.resolve(testDir, '../../web/public');

const cleanupFns: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop();
    if (fn !== undefined) await fn();
  }
});

async function startMockAnthropic(): Promise<{ baseUrl: string; getCalls: () => number }> {
  let calls = 0;
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/messages') {
      calls += 1;
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages?: Array<{ content?: string }>;
        };
        const prompt = body.messages?.[0]?.content ?? '';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            content: [{ type: 'text', text: `Verified reply (${calls}): ${prompt}` }],
            usage: { input_tokens: 18, output_tokens: 11, cache_read_input_tokens: 2 },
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
  if (addr === null || typeof addr === 'string') throw new Error('Unexpected mock address');
  cleanupFns.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { baseUrl: `http://127.0.0.1:${addr.port}`, getCalls: () => calls };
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
  const rawCookie = res.headers.get('set-cookie');
  return {
    status: res.status,
    json,
    setCookie: rawCookie !== null ? (rawCookie.split(';')[0] ?? null) : null,
  };
}

describe('Slice 5B full-stack Web/PWA + real Server + SQLite + WS + Approval E2E', () => {
  it('completes register/login -> provider -> 0 empty sessions -> message + WS stream + replay -> approval 409/approve/deny -> snapshot consistency -> SW policy', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yidot-5b-e2e-'));
    const allowlistPath = path.join(dir, 'mount-allowlist.json');
    fs.writeFileSync(
      allowlistPath,
      JSON.stringify({ version: 1, allowedRoots: [], blockedPatterns: [], nonHomeReadOnly: true }),
      'utf8',
    );
    const hasBuiltSpa = fs.existsSync(path.join(webDistDir, 'index.html'));
    const staticWebDir = hasBuiltSpa ? webDistDir : webPublicDir;
    const mock = await startMockAnthropic();

    const app = createAppContext({
      dbPath: path.join(dir, 'yidot.sqlite'),
      durableStorageDir: path.join(dir, 'durable'),
      masterKeyBuffer: Buffer.alloc(32, 55),
      masterKeyId: 'k1',
      mountAllowlistPath: allowlistPath,
      runnerCliPath,
      allowedOrigins: ['http://127.0.0.1:5173'],
      defaultEngineKind: 'coding',
      maxConcurrentContainers: 2,
      allowInsecureLoopbackProviders: true,
      staticWebDir,
    });
    const started = await app.start({ host: '127.0.0.1', port: 0 });
    const baseUrl = `http://127.0.0.1:${started.port}`;
    const wsUrl = `ws://127.0.0.1:${started.port}/api/ws`;
    cleanupFns.push(async () => {
      await app.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    // 1. Static PWA shell & SW NetworkOnly policy verification
    if (hasBuiltSpa) {
      const indexRes = await fetch(`${baseUrl}/`);
      expect(indexRes.status).toBe(200);
      expect(indexRes.headers.get('cache-control')).toBe('no-cache');
      const html = await indexRes.text();
      expect(html).toContain('manifest.webmanifest');
      expect(html).toContain('<div id="root"></div>');
    }
    const swRes = await fetch(`${baseUrl}/sw.js`);
    expect(swRes.status).toBe(200);
    expect(swRes.headers.get('cache-control')).toBe('no-cache');
    const swText = await swRes.text();
    expect(swText).toContain("startsWith('/api/')");
    expect(swText).toContain("'network_only'");

    const manifestRes = await fetch(`${baseUrl}/manifest.webmanifest`);
    expect(manifestRes.status).toBe(200);

    // 2. Register -> Login -> /api/auth/me
    const reg = await reqJson(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      body: { username: 'e2euser', displayName: 'E2E Owner', password: 'strong-e2e-password' },
    });
    expect(reg.status).toBe(201);
    const ownerUserId = parseUserId((reg.json.user as { userId: string }).userId);
    const homeWsId = String((reg.json.homeWorkspace as { workspaceId: string }).workspaceId);

    const login = await reqJson(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { username: 'e2euser', password: 'strong-e2e-password' },
    });
    expect(login.status).toBe(200);
    const cookie = login.setCookie!;

    const me = AuthMeResponseSchema.parse((await reqJson(`${baseUrl}/api/auth/me`, { cookie })).json);
    expect(me.username).toBe('e2euser');
    expect(me.displayName).toBe('E2E Owner');

    // 3. Configure local mock Anthropic provider & verify fresh account has 0 sessions
    const prov = await reqJson(`${baseUrl}/api/admin/providers`, {
      method: 'POST',
      cookie,
      body: {
        name: 'e2e-mock',
        apiKind: 'anthropic-messages',
        baseUrl: mock.baseUrl,
        defaultModel: 'claude-e2e',
        apiKey: 'sk-e2e-secret',
        isDefault: true,
      },
    });
    expect(prov.status).toBe(201);

    const initialSessions = SessionListResponseSchema.parse(
      (await reqJson(`${baseUrl}/api/workspaces/${homeWsId}/sessions`, { cookie })).json,
    );
    expect(initialSessions.sessions).toHaveLength(0);

    // 4. Create coding session & subscribe via real WS
    const createdSess = await reqJson(`${baseUrl}/api/workspaces/${homeWsId}/sessions`, {
      method: 'POST',
      cookie,
      body: { title: 'E2E Flow', engineKind: 'coding' },
    });
    expect(createdSess.status).toBe(201);
    const sessionId = parseSessionId(createdSess.json.sessionId);

    const ws = new WebSocket(wsUrl, { headers: { origin: 'http://127.0.0.1:5173', cookie } });
    const frames: Array<{ type?: string; seq?: number; event?: { eventType: string; text?: string } }> = [];
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', (err) => reject(err));
    });
    ws.on('message', (data) => {
      frames.push(JSON.parse(data.toString()) as { type?: string; seq?: number; event?: { eventType: string; text?: string } });
    });
    ws.send(JSON.stringify({ type: 'subscribe', sessionId }));
    await new Promise((r) => setTimeout(r, 30));

    // 5. Send message -> observe WS streaming & SQLite persistence + idempotent replay
    const turn1Res = await reqJson(`${baseUrl}/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      cookie,
      body: { content: 'hello web e2e', requestId: 'req-e2e-1' },
    });
    expect(turn1Res.status).toBe(200);
    const turn1 = SingleTurnResponseSchema.parse(turn1Res.json);
    expect(turn1.replyText).toBe('Verified reply (1): hello web e2e');
    expect(mock.getCalls()).toBe(1);

    await new Promise((r) => setTimeout(r, 40));
    const events = frames.filter((f) => f.event !== undefined);
    expect(events.some((f) => f.event?.eventType === 'text_delta')).toBe(true);
    expect(events.some((f) => f.event?.eventType === 'turn_finished')).toBe(true);
    const seqs = events.map((f) => f.seq ?? 0);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    ws.close();

    const replayRes = await reqJson(`${baseUrl}/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      cookie,
      body: { content: 'hello web e2e', requestId: 'req-e2e-1' },
    });
    expect(replayRes.status).toBe(200);
    expect(replayRes.json.turnId).toBe(turn1.turnId);
    expect(mock.getCalls()).toBe(1);

    // 6. Real L6 approvals: stale digest 409, approve with rendered digest, deny #2
    const future = toUtcIsoTimestamp(new Date(Date.now() + 600_000));
    const apr1 = app.approvals.proposeApproval({
      ownerUserId,
      sessionId,
      sourceRuntime: 'coding',
      sourceKey: 'e2e-apr-1',
      operation: { kind: 'artifact.create_private', label: 'summary.md', contentBytes: 128 },
      targetDescriptor: 'write summary.md',
      argumentsPayload: { label: 'summary.md', size: 128 },
      expiresAt: future,
    });
    const apr2 = app.approvals.proposeApproval({
      ownerUserId,
      sessionId,
      sourceRuntime: 'coding',
      sourceKey: 'e2e-apr-2',
      operation: { kind: 'artifact.create_private', label: 'delete.sh', contentBytes: 64 },
      targetDescriptor: 'write delete.sh',
      argumentsPayload: { label: 'delete.sh', size: 64 },
      expiresAt: future,
    });

    const listApr = ApprovalListResponseSchema.parse(
      (await reqJson(`${baseUrl}/api/sessions/${sessionId}/approvals`, { cookie })).json,
    );
    expect(listApr.approvals).toHaveLength(2);

    const badDigest = await reqJson(`${baseUrl}/api/approvals/${apr1.approvalId}/decision`, {
      method: 'POST',
      cookie,
      body: { requestId: 'apr-dec-bad', parametersDigest: '0'.repeat(64), decision: 'approve' },
    });
    expect(badDigest.status).toBe(409);
    expect(badDigest.json.code).toBe('APPROVAL_DIGEST_MISMATCH');

    const okApprove = ApprovalDecisionResponseSchema.parse(
      (
        await reqJson(`${baseUrl}/api/approvals/${apr1.approvalId}/decision`, {
          method: 'POST',
          cookie,
          body: { requestId: 'apr-dec-ok-1', parametersDigest: apr1.parametersDigest, decision: 'approve' },
        })
      ).json,
    );
    expect(okApprove.approval.state).toBe('approved');

    const okDeny = ApprovalDecisionResponseSchema.parse(
      (
        await reqJson(`${baseUrl}/api/approvals/${apr2.approvalId}/decision`, {
          method: 'POST',
          cookie,
          body: { requestId: 'apr-dec-deny-2', parametersDigest: apr2.parametersDigest, decision: 'deny' },
        })
      ).json,
    );
    expect(okDeny.approval.state).toBe('denied');

    // 7. Refresh snapshot confirms persisted messages, settled approvals, and latestSeq watermark
    const snap = SessionSnapshotResponseSchema.parse(
      (await reqJson(`${baseUrl}/api/sessions/${sessionId}/snapshot`, { cookie })).json,
    );
    expect(snap.messages.map((m) => m.content)).toEqual([
      'hello web e2e',
      'Verified reply (1): hello web e2e',
    ]);
    expect(snap.approvals.find((a) => a.approvalId === apr1.approvalId)?.state).toBe('approved');
    expect(snap.approvals.find((a) => a.approvalId === apr2.approvalId)?.state).toBe('denied');
    expect(snap.latestSeq).toBeGreaterThanOrEqual(2);
  });
});
