import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { CORE_MIGRATIONS, DatabaseContext, SecretsVault, UsageStore } from '@yidot/core';
import {
  YiDotError,
  parseProviderId,
  parseRunId,
  parseSessionId,
  parseUserId,
  parseWorkspaceId,
  type ToolDefinition,
} from '@yidot/protocol';
import { MeteredModelTransport } from '@yidot/runtime-durable';
import { HostModelProxy } from '../src/orchestration/host-model-proxy.js';
import { ProviderRegistry } from '../src/providers/provider-client.js';

const cleanupFns: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop();
    if (fn !== undefined) await fn();
  }
});

async function startMockServer(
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

function makeFixture() {
  const db = DatabaseContext.open({ path: ':memory:' });
  db.migrate(CORE_MIGRATIONS);
  const vault = new SecretsVault({
    activeKeyId: 'k1',
    keys: [{ keyId: 'k1', key: Buffer.alloc(32, 11) }],
    clock: { now: () => new Date() },
  });
  const nowIso = new Date().toISOString();
  const adminUserId = parseUserId('usr_p6_admin');
  const wsId = parseWorkspaceId('ws_p6');
  const sessionId = parseSessionId('sess_p6');
  const dotId = 'dot_p6';
  db.prepareCached(
    `INSERT INTO users(id, username, display_name, password_hash, role, status, permissions_json, created_at, updated_at)
     VALUES (?, 'admin', 'Admin', 'hash', 'admin', 'active', '[]', ?, ?)`,
  ).run(adminUserId, nowIso, nowIso);
  db.prepareCached(
    `INSERT INTO dots(id, owner_user_id, display_name, is_default, version, prompts_json, policy_json, identity_hash, status, created_at, updated_at)
     VALUES (?, ?, 'Dot', 1, 1, '{}', '{}', ?, 'active', ?, ?)`,
  ).run(dotId, adminUserId, '0'.repeat(64), nowIso, nowIso);
  db.prepareCached(
    `INSERT INTO workspaces(id, owner_user_id, dot_id, name, dir_name, execution_mode, is_home, onboarding_state, onboarding_revision, memory_store_revision, created_at, updated_at)
     VALUES (?, ?, ?, 'Home', 'home-p6', 'host', 1, 'completed', 0, 0, ?, ?)`,
  ).run(wsId, adminUserId, dotId, nowIso, nowIso);
  db.prepareCached(
    `INSERT INTO sessions(id, workspace_id, owner_user_id, title, engine_kind, runtime_state, provider_id, config_fingerprint, runtime_revision, fence_epoch, created_at, updated_at)
     VALUES (?, ?, ?, 'P6', 'coding', 'ready', NULL, ?, 1, 0, ?, ?)`,
  ).run(sessionId, wsId, adminUserId, '0'.repeat(64), nowIso, nowIso);

  const actor = {
    userId: adminUserId,
    role: 'admin' as const,
    status: 'active' as const,
    permissions: new Set<never>(),
    authSessionId: 'auth_p6',
    surface: 'http' as const,
  };
  const providers = new ProviderRegistry({ db, vault, allowInsecureLoopback: true });
  const usage = new UsageStore(db);
  cleanupFns.push(async () => {
    vault.close();
    db.close();
  });
  return { db, vault, providers, usage, actor, adminUserId, wsId, sessionId };
}

const MEMORY_TOOL: ToolDefinition = {
  name: 'memory.search',
  description: 'Search workspace memory.',
  inputSchema: {
    type: 'object',
    properties: { query: { type: 'string' } },
    required: ['query'],
  },
};

describe('Slice 6 P0-1: Provider tools codec & HostModelProxy', () => {
  it('supports Anthropic tool definitions, tool_use parsing, tool_result round-trip, and plain text compatibility', async () => {
    const seenBodies: Record<string, unknown>[] = [];
    const baseUrl = await startMockServer((_req, body, res) => {
      seenBodies.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      if (seenBodies.length === 1) {
        res.end(
          JSON.stringify({
            stop_reason: 'tool_use',
            content: [
              { type: 'text', text: 'Searching memory' },
              { type: 'tool_use', id: 'tu_1', name: 'memory.search', input: { query: 'alpha' } },
            ],
            usage: { input_tokens: 12, output_tokens: 8, cache_read_input_tokens: 3 },
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Found alpha note.' }],
          usage: { input_tokens: 20, output_tokens: 6, cache_read_input_tokens: 5 },
        }),
      );
    });

    const fx = makeFixture();
    const prov = fx.providers.createProvider(fx.actor, {
      name: 'ant-tools',
      apiKind: 'anthropic-messages',
      baseUrl,
      defaultModel: 'claude-tool',
      apiKey: 'sk-ant-secret-key',
      isDefault: true,
    });
    const transport = new MeteredModelTransport();
    let callSeq = 0;
    const proxy = new HostModelProxy({
      transport,
      invokeProvider: async (input) => {
        callSeq += 1;
        const res = await fx.providers.invoke(input);
        fx.usage.recordRunUsage({
          runId: parseRunId(`${input.runId}_${callSeq}`),
          userId: input.ownerUserId,
          workspaceId: fx.wsId,
          sessionId: input.sessionId,
          providerId: input.providerId,
          modelId: input.modelId,
          inputTokens: res.inputTokens,
          outputTokens: res.outputTokens,
          cacheReadTokens: res.cacheReadTokens ?? 0,
          verifiedCostUsd: null,
        });
        return res;
      },
    });
    await proxy.start();
    cleanupFns.push(() => proxy.close());

    const cred = proxy.registerRun({
      sessionId: fx.sessionId,
      runId: parseRunId('run_ant_tools'),
      ownerUserId: fx.adminUserId,
      providerId: prov.providerId,
      modelId: 'claude-tool',
      authorizeDispatch: () => {},
    });

    const r1 = await fetch(`${cred.baseUrl}/v1/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cred.ephemeralToken}` },
      body: JSON.stringify({
        prompt: 'Find alpha',
        systemPrompt: 'Use tools.',
        tools: [MEMORY_TOOL],
        exchanges: [],
      }),
    });
    expect(r1.status).toBe(200);
    const j1 = (await r1.json()) as Record<string, unknown>;
    expect(j1.stopReason).toBe('tool_use');
    expect(j1.toolCalls).toEqual([
      { toolCallId: 'tu_1', toolName: 'memory.search', args: { query: 'alpha' } },
    ]);

    const r2 = await fetch(`${cred.baseUrl}/v1/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cred.ephemeralToken}` },
      body: JSON.stringify({
        prompt: 'Find alpha',
        systemPrompt: 'Use tools.',
        tools: [MEMORY_TOOL],
        exchanges: [
          {
            assistantText: 'Searching memory',
            toolCalls: [{ toolCallId: 'tu_1', toolName: 'memory.search', args: { query: 'alpha' } }],
            toolResults: [
              {
                toolCallId: 'tu_1',
                toolName: 'memory.search',
                outcome: { kind: 'ok', output: [{ title: 'Alpha', content: 'Value 42' }] },
              },
            ],
          },
        ],
      }),
    });
    expect(r2.status).toBe(200);
    const j2 = (await r2.json()) as Record<string, unknown>;
    expect(j2.stopReason).toBe('stop');
    expect(j2.text).toBe('Found alpha note.');

    // Verify wire request carried Anthropic tool definitions and tool_result block
    expect(seenBodies[0]?.tools).toEqual([
      { name: 'memory.search', description: 'Search workspace memory.', input_schema: MEMORY_TOOL.inputSchema },
    ]);
    const msgs2 = seenBodies[1]?.messages as Array<{ role: string; content: unknown }>;
    expect(msgs2[1]?.role).toBe('assistant');
    expect(msgs2[2]?.role).toBe('user');
    expect(JSON.stringify(msgs2[2]?.content)).toContain('tool_result');
    expect(JSON.stringify(msgs2[2]?.content)).toContain('tu_1');

    // Usage accumulated accurately across both rounds
    const summary = fx.usage.summarize({ sessionId: fx.sessionId });
    expect(summary.inputTokens).toBe(32);
    expect(summary.outputTokens).toBe(14);
  });

  it('supports OpenAI tool definitions, tool_calls parsing, role=tool round-trip, and plain text compatibility', async () => {
    const seenBodies: Record<string, unknown>[] = [];
    const baseUrl = await startMockServer((_req, body, res) => {
      seenBodies.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      if (seenBodies.length === 1) {
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_oai_1',
                      type: 'function',
                      function: { name: 'memory.search', arguments: '{"query":"beta"}' },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 15, completion_tokens: 7 },
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: { role: 'assistant', content: 'Beta confirmed.' },
            },
          ],
          usage: { prompt_tokens: 25, completion_tokens: 5 },
        }),
      );
    });

    const fx = makeFixture();
    const prov = fx.providers.createProvider(fx.actor, {
      name: 'oai-tools',
      apiKind: 'openai-completions',
      baseUrl,
      defaultModel: 'gpt-tool',
      apiKey: 'sk-oai-secret-key',
      isDefault: true,
    });
    const proxy = new HostModelProxy({
      transport: new MeteredModelTransport(),
      invokeProvider: (input) => fx.providers.invoke(input),
    });
    await proxy.start();
    cleanupFns.push(() => proxy.close());
    const cred = proxy.registerRun({
      sessionId: fx.sessionId,
      runId: parseRunId('run_oai_tools'),
      ownerUserId: fx.adminUserId,
      providerId: prov.providerId,
      modelId: 'gpt-tool',
      authorizeDispatch: () => {},
    });

    const r1 = await fetch(`${cred.baseUrl}/v1/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cred.ephemeralToken}` },
      body: JSON.stringify({ prompt: 'Find beta', tools: [MEMORY_TOOL], exchanges: [] }),
    });
    expect(r1.status).toBe(200);
    const j1 = (await r1.json()) as Record<string, unknown>;
    expect(j1.stopReason).toBe('tool_use');
    expect(j1.toolCalls).toEqual([
      { toolCallId: 'call_oai_1', toolName: 'memory.search', args: { query: 'beta' } },
    ]);

    const r2 = await fetch(`${cred.baseUrl}/v1/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cred.ephemeralToken}` },
      body: JSON.stringify({
        prompt: 'Find beta',
        tools: [MEMORY_TOOL],
        exchanges: [
          {
            assistantText: '',
            toolCalls: [{ toolCallId: 'call_oai_1', toolName: 'memory.search', args: { query: 'beta' } }],
            toolResults: [
              { toolCallId: 'call_oai_1', toolName: 'memory.search', outcome: { kind: 'ok', output: { hit: true } } },
            ],
          },
        ],
      }),
    });
    expect(r2.status).toBe(200);
    const j2 = (await r2.json()) as Record<string, unknown>;
    expect(j2.text).toBe('Beta confirmed.');

    expect(seenBodies[0]?.tools).toEqual([
      {
        type: 'function',
        function: { name: 'memory.search', description: 'Search workspace memory.', parameters: MEMORY_TOOL.inputSchema },
      },
    ]);
    const msgs2 = seenBodies[1]?.messages as Array<{ role: string; tool_call_id?: string }>;
    expect(msgs2.some((m) => m.role === 'tool' && m.tool_call_id === 'call_oai_1')).toBe(true);
  });

  it('maps HTTP 502, malformed JSON, timeout, and abort to explicit YiDotError codes without empty success', async () => {
    let mode: '502' | 'bad_json' | 'empty_choices' | 'slow' = '502';
    const baseUrl = await startMockServer((_req, _body, res) => {
      if (mode === '502') {
        res.writeHead(502, { 'content-type': 'text/plain' });
        res.end('boom sk-err-secret');
        return;
      }
      if (mode === 'bad_json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{not valid json');
        return;
      }
      if (mode === 'empty_choices') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [] }));
        return;
      }
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: 'late' } }] }));
        }
      }, 2_000);
      res.once('close', () => clearTimeout(timer));
    });

    const fx = makeFixture();
    const prov = fx.providers.createProvider(fx.actor, {
      name: 'err-oai',
      apiKind: 'openai-completions',
      baseUrl,
      defaultModel: 'gpt-err',
      apiKey: 'sk-err-secret',
      isDefault: true,
    });
    const baseInput = {
      sessionId: fx.sessionId,
      runId: parseRunId('run_err'),
      ownerUserId: fx.adminUserId,
      providerId: parseProviderId(prov.providerId),
      modelId: 'gpt-err',
      prompt: 'test',
      systemPrompt: '',
    };

    // 502 redacts secret & returns PROVIDER_ERROR
    mode = '502';
    await expect(
      fx.providers.invoke({ ...baseInput, signal: new AbortController().signal }),
    ).rejects.toSatisfy((err: unknown) => err instanceof YiDotError && err.code === 'PROVIDER_ERROR' && !err.message.includes('sk-err-secret'));

    // Malformed JSON returns PROVIDER_ERROR
    mode = 'bad_json';
    await expect(
      fx.providers.invoke({ ...baseInput, signal: new AbortController().signal }),
    ).rejects.toSatisfy((err: unknown) => err instanceof YiDotError && err.code === 'PROVIDER_ERROR');

    // Empty choices returns PROVIDER_ERROR (never silent empty text)
    mode = 'empty_choices';
    await expect(
      fx.providers.invoke({ ...baseInput, signal: new AbortController().signal }),
    ).rejects.toSatisfy((err: unknown) => err instanceof YiDotError && err.code === 'PROVIDER_ERROR');

    // AbortSignal returns TURN_ABORTED
    mode = 'slow';
    const abortCtrl = new AbortController();
    setTimeout(() => abortCtrl.abort(), 30);
    await expect(
      fx.providers.invoke({ ...baseInput, signal: abortCtrl.signal }),
    ).rejects.toSatisfy((err: unknown) => err instanceof YiDotError && err.code === 'TURN_ABORTED');

    // MeteredModelTransport timeout returns PROVIDER_TIMEOUT
    const fastTimeout = new MeteredModelTransport({ defaultTimeoutMs: 40 });
    await expect(
      fastTimeout.dispatch({
        sessionId: fx.sessionId,
        runId: parseRunId('run_timeout'),
        providerId: prov.providerId,
        modelId: 'gpt-err',
        enqueuedAtMs: Date.now(),
        authorizeDispatch: async () => {},
        invoke: (opts) => fx.providers.invoke({ ...baseInput, signal: opts.signal }),
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof YiDotError && err.code === 'PROVIDER_TIMEOUT');
  });
});
