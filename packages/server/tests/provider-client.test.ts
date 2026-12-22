import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { CORE_MIGRATIONS, DatabaseContext, SecretsVault, SecurityKernel } from '@yidot/core';
import { parseRunId, parseSessionId, parseUserId, YiDotError } from '@yidot/protocol';
import { ProviderRegistry } from '../src/providers/provider-client.js';

const openDbs: DatabaseContext[] = [];
const openServers: http.Server[] = [];

afterEach(async () => {
  while (openServers.length > 0) {
    const s = openServers.pop();
    if (s !== undefined) await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
});

async function startMockServer(
  handler: (req: http.IncomingMessage, body: Record<string, unknown>, res: http.ServerResponse) => void,
): Promise<string> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      handler(req, parsed, res);
    });
  });
  openServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('Unexpected address');
  return `http://127.0.0.1:${addr.port}`;
}

function seedUsers() {
  const db = DatabaseContext.open({ path: ':memory:' });
  openDbs.push(db);
  db.migrate(CORE_MIGRATIONS);
  const now = '2026-12-21T00:00:00.000Z';
  const adminId = parseUserId('u-prov-admin');
  const memberId = parseUserId('u-prov-member');
  db.prepareCached(
    `INSERT INTO users(id, username, display_name, password_hash, role, status, permissions_json, created_at, updated_at)
     VALUES (?, 'admin', 'Admin', 'h', 'admin', 'active', '[]', ?, ?)`,
  ).run(adminId, now, now);
  db.prepareCached(
    `INSERT INTO users(id, username, display_name, password_hash, role, status, permissions_json, created_at, updated_at)
     VALUES (?, 'member', 'Member', 'h', 'member', 'active', '[]', ?, ?)`,
  ).run(memberId, now, now);

  const vault = new SecretsVault({
    activeKeyId: 'k1',
    keys: [{ keyId: 'k1', key: Buffer.alloc(32, 31) }],
  });
  const security = new SecurityKernel({ db, vault });
  const admin = security.authenticateCookie(security.issueSessionCookie(adminId, 60_000).cookieHeader, 'http');
  const member = security.authenticateCookie(security.issueSessionCookie(memberId, 60_000).cookieHeader, 'http');
  return { db, vault, admin, member };
}

describe('L1 ProviderRegistry & HTTP Client (Anthropic + OpenAI-compatible)', () => {
  it('enforces admin-only creation, HTTPS/SSRF guards, encrypted storage, and redacts keys on error', async () => {
    const { db, vault, admin, member } = seedUsers();
    const secretKey = 'sk-secret-provider-key-999';

    const failingUrl = await startMockServer((_req, _body, res) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: `Upstream echoed ${secretKey}` }));
    });

    const registry = new ProviderRegistry({ db, vault, allowInsecureLoopback: true });
    const strictRegistry = new ProviderRegistry({ db, vault, allowInsecureLoopback: false });

    // Non-admin denied
    expect(() =>
      registry.createProvider(member, {
        name: 'blocked',
        apiKind: 'anthropic-messages',
        baseUrl: failingUrl,
        defaultModel: 'claude-x',
        apiKey: secretKey,
        isDefault: true,
      }),
    ).toThrow(YiDotError);

    // Non-HTTPS non-loopback rejected
    expect(() =>
      registry.createProvider(admin, {
        name: 'plain-http',
        apiKind: 'openai-completions',
        baseUrl: 'http://example.com',
        defaultModel: 'gpt-x',
        apiKey: secretKey,
        isDefault: false,
      }),
    ).toThrow(YiDotError);

    // Loopback HTTP rejected when allowInsecureLoopback is false
    expect(() =>
      strictRegistry.createProvider(admin, {
        name: 'loopback-denied',
        apiKind: 'openai-completions',
        baseUrl: failingUrl,
        defaultModel: 'gpt-x',
        apiKey: secretKey,
        isDefault: false,
      }),
    ).toThrow(YiDotError);

    const created = registry.createProvider(admin, {
      name: 'failing-prov',
      apiKind: 'anthropic-messages',
      baseUrl: failingUrl,
      defaultModel: 'claude-fail',
      apiKey: secretKey,
      isDefault: true,
    });

    const rawRow = db
      .prepareCached('SELECT api_key_ciphertext FROM providers WHERE id = ?')
      .get(created.providerId) as { api_key_ciphertext: string };
    expect(rawRow.api_key_ciphertext.startsWith('v1:')).toBe(true);
    expect(rawRow.api_key_ciphertext).not.toContain(secretKey);

    const listed = registry.listProviders(admin);
    expect(JSON.stringify(listed)).not.toContain(secretKey);
    expect(JSON.stringify(listed)).not.toContain('api_key_ciphertext');

    // Upstream 500 must NOT leak API key in error message
    let caughtError: unknown;
    try {
      await registry.invoke({
        sessionId: parseSessionId('s-1'),
        runId: parseRunId('r-1'),
        ownerUserId: admin.userId,
        providerId: created.providerId,
        modelId: 'claude-fail',
        prompt: 'hi',
        systemPrompt: '',
        signal: new AbortController().signal,
      });
    } catch (err) {
      caughtError = err;
    }
    expect(caughtError).toBeInstanceOf(YiDotError);
    expect((caughtError as Error).message).not.toContain(secretKey);
  });

  it('invokes Anthropic Messages and OpenAI Chat Completions with exact headers, usage, and honest unpriced cost', async () => {
    const { db, vault, admin } = seedUsers();
    let seenAnthropicHeader = '';
    let seenAnthropicVersion = '';
    let seenOpenAiAuth = '';

    const anthropicUrl = await startMockServer((req, _body, res) => {
      seenAnthropicHeader = String(req.headers['x-api-key'] ?? '');
      seenAnthropicVersion = String(req.headers['anthropic-version'] ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          content: [{ type: 'text', text: 'anthropic-reply' }],
          usage: { input_tokens: 15, output_tokens: 8, cache_read_input_tokens: 3 },
        }),
      );
    });

    const openAiUrl = await startMockServer((req, _body, res) => {
      seenOpenAiAuth = String(req.headers.authorization ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: 'openai-reply' } }],
          usage: { prompt_tokens: 11, completion_tokens: 6 },
        }),
      );
    });

    const registry = new ProviderRegistry({ db, vault, allowInsecureLoopback: true });
    const pAnthropic = registry.createProvider(admin, {
      name: 'anthropic-mock',
      apiKind: 'anthropic-messages',
      baseUrl: anthropicUrl,
      defaultModel: 'claude-sonnet',
      apiKey: 'sk-ant-test-key',
      isDefault: true,
    });
    const pOpenAi = registry.createProvider(admin, {
      name: 'openai-mock',
      apiKind: 'openai-completions',
      baseUrl: openAiUrl,
      defaultModel: 'gpt-test',
      apiKey: 'sk-oai-test-key',
      isDefault: false,
    });

    const r1 = await registry.invoke({
      sessionId: parseSessionId('s-ant'),
      runId: parseRunId('r-ant'),
      ownerUserId: admin.userId,
      providerId: pAnthropic.providerId,
      modelId: 'claude-sonnet',
      prompt: 'hello',
      systemPrompt: 'be concise',
      signal: new AbortController().signal,
    });
    expect(seenAnthropicHeader).toBe('sk-ant-test-key');
    expect(seenAnthropicVersion).toBe('2023-06-01');
    expect(r1).toEqual({
      text: 'anthropic-reply',
      toolCalls: [],
      stopReason: 'stop',
      inputTokens: 15,
      outputTokens: 8,
      cacheReadTokens: 3,
      reportedCostUsd: null,
    });

    const r2 = await registry.invoke({
      sessionId: parseSessionId('s-oai'),
      runId: parseRunId('r-oai'),
      ownerUserId: admin.userId,
      providerId: pOpenAi.providerId,
      modelId: 'gpt-test',
      prompt: 'hello',
      systemPrompt: 'be concise',
      signal: new AbortController().signal,
    });
    expect(seenOpenAiAuth).toBe('Bearer sk-oai-test-key');
    expect(r2).toEqual({
      text: 'openai-reply',
      toolCalls: [],
      stopReason: 'stop',
      inputTokens: 11,
      outputTokens: 6,
      cacheReadTokens: 0,
      reportedCostUsd: null,
    });
  });
});
