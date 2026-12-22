import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CORE_MIGRATIONS,
  AuditSink,
  DatabaseContext,
  DotRegistry,
  MemoryService,
  MountConfinementPolicy,
  RunContextSnapshotStore,
  SecretsVault,
  SecurityKernel,
  UsageStore,
} from '@yidot/core';
import {
  parseDotId,
  parseProviderId,
  parseSessionId,
  parseTurnId,
  parseUserId,
  parseWorkspaceId,
  type SessionId,
} from '@yidot/protocol';
import { MeteredModelTransport } from '@yidot/runtime-durable';
import { SingleTurnGateway } from '../src/http/single-turn-gateway.js';
import { CodingProcessLauncher } from '../src/orchestration/coding-launcher.js';
import { HostModelProxy } from '../src/orchestration/host-model-proxy.js';
import { SessionQueue } from '../src/orchestration/session-queue.js';
import { HostToolBroker, DEFAULT_ALLOWED_TOOL_NAMES } from '../src/orchestration/tool-broker.js';
import { TurnOrchestrator } from '../src/orchestration/turn-orchestrator.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const runnerCliPath = path.resolve(testDir, '../../runner-coding/dist/cli.js');

const cleanupFns: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop();
    if (fn !== undefined) await fn();
  }
});

async function httpJson(
  url: string,
  options: { method?: string; cookie?: string; body?: unknown } = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(url, {
    method: options.method ?? 'GET',
    headers: {
      ...(options.cookie !== undefined ? { cookie: options.cookie } : {}),
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

describe('L1 Single-Turn Main Spine E2E (coding subprocess + durable seam + ACL)', () => {
  it('routes authenticated coding turn through HostModelProxy -> real runner-coding subprocess -> UsageStore/AuditSink/Snapshot', async () => {
    const db = DatabaseContext.open({ path: ':memory:' });
    db.migrate(CORE_MIGRATIONS);
    const vault = new SecretsVault({
      activeKeyId: 'k1',
      keys: [{ keyId: 'k1', key: Buffer.alloc(32, 9) }],
    });
    const security = new SecurityKernel({ db, vault });
    const audit = new AuditSink(db);
    const usage = new UsageStore(db);
    const dots = new DotRegistry(db, { audit });
    const memory = new MemoryService({ db, security, audit });
    const snapshots = new RunContextSnapshotStore();
    const queue = new SessionQueue({ maxConcurrentContainers: 2 });

    const adminId = parseUserId('u-admin-1');
    const memberId = parseUserId('u-member-1');
    const now = '2026-12-20T00:00:00.000Z';
    db.prepareCached(
      `INSERT INTO users(id, username, display_name, password_hash, role, status, permissions_json, created_at, updated_at)
       VALUES (?, 'admin', 'Admin', 'h', 'admin', 'active', '[]', ?, ?)`,
    ).run(adminId, now, now);
    db.prepareCached(
      `INSERT INTO users(id, username, display_name, password_hash, role, status, permissions_json, created_at, updated_at)
       VALUES (?, 'member', 'Member', 'h', 'member', 'active', '[]', ?, ?)`,
    ).run(memberId, now, now);

    const providerId = parseProviderId('prov-1');
    db.prepareCached(
      `INSERT INTO providers(id, name, api_kind, base_url, default_model, api_key_ciphertext, priority, enabled, is_default, created_at, updated_at)
       VALUES (?, 'mock-prov', 'anthropic-messages', 'https://mock.local', 'claude-mock', ?, 1, 1, 1, ?, ?)`,
    ).run(
      providerId,
      vault.seal({ ownerUserId: 'system', recordId: providerId, purpose: 'provider.api_key' }, 'sk-real-secret-never-leaves-host'),
      now,
      now,
    );

    const dot = dots.create({
      dotId: parseDotId('dot-1'),
      ownerUserId: adminId,
      displayName: 'YiDot',
      isDefault: true,
      prompts: { identity: 'You are YiDot.', soul: 'Direct.', workflow: 'Verify.', tools: 'Echo.' },
      policy: {
        managedSkills: { mode: 'inherit' },
        hostSkills: { mode: 'disabled' },
        hostContextEnabled: true,
        allowedMcpServerIds: [],
        autoCompactEnabled: true,
      },
    });

    const hostWs = parseWorkspaceId('ws-host-1');
    const codingSession = parseSessionId('sess-coding-1');
    const durableSession = parseSessionId('sess-durable-1');
    const memberWs = parseWorkspaceId('ws-member-1');
    const memberHostSession = parseSessionId('sess-member-host-1');
    const memberContainerWs = parseWorkspaceId('ws-member-container-1');
    const memberContainerSession = parseSessionId('sess-member-container-1');
    db.prepareCached(
      `INSERT INTO workspaces(id, owner_user_id, dot_id, name, dir_name, execution_mode, is_home, onboarding_state, memory_store_revision, created_at, updated_at)
       VALUES (?, ?, ?, 'HostHome', 'host-home', 'host', 1, 'pending', 0, ?, ?)`,
    ).run(hostWs, adminId, dot.dotId, now, now);
    db.prepareCached(
      `INSERT INTO workspaces(id, owner_user_id, dot_id, name, dir_name, execution_mode, is_home, onboarding_state, memory_store_revision, created_at, updated_at)
       VALUES (?, ?, ?, 'MemberHome', 'member-home', 'host', 1, 'pending', 0, ?, ?)`,
    ).run(memberWs, memberId, dot.dotId, now, now);
    db.prepareCached(
      `INSERT INTO workspaces(id, owner_user_id, dot_id, name, dir_name, execution_mode, is_home, onboarding_state, memory_store_revision, created_at, updated_at)
       VALUES (?, ?, ?, 'MemberContainer', 'member-container', 'container', 0, 'pending', 0, ?, ?)`,
    ).run(memberContainerWs, memberId, dot.dotId, now, now);
    db.prepareCached(
      `INSERT INTO sessions(id, workspace_id, owner_user_id, title, engine_kind, runtime_state, provider_id, config_fingerprint, runtime_revision, fence_epoch, created_at, updated_at)
       VALUES (?, ?, ?, 'Coding', 'coding', 'ready', ?, ?, 1, 0, ?, ?)`,
    ).run(codingSession, hostWs, adminId, providerId, '0'.repeat(64), now, now);
    db.prepareCached(
      `INSERT INTO sessions(id, workspace_id, owner_user_id, title, engine_kind, runtime_state, provider_id, config_fingerprint, runtime_revision, fence_epoch, created_at, updated_at)
       VALUES (?, ?, ?, 'Durable', 'durable', 'ready', ?, ?, 1, 0, ?, ?)`,
    ).run(durableSession, hostWs, adminId, providerId, '0'.repeat(64), now, now);
    db.prepareCached(
      `INSERT INTO sessions(id, workspace_id, owner_user_id, title, engine_kind, runtime_state, provider_id, config_fingerprint, runtime_revision, fence_epoch, created_at, updated_at)
       VALUES (?, ?, ?, 'MemberHost', 'coding', 'ready', ?, ?, 1, 0, ?, ?)`,
    ).run(memberHostSession, memberWs, memberId, providerId, '0'.repeat(64), now, now);
    db.prepareCached(
      `INSERT INTO sessions(id, workspace_id, owner_user_id, title, engine_kind, runtime_state, provider_id, config_fingerprint, runtime_revision, fence_epoch, created_at, updated_at)
       VALUES (?, ?, ?, 'MemberContainer', 'coding', 'ready', ?, ?, 1, 0, ?, ?)`,
    ).run(memberContainerSession, memberContainerWs, memberId, providerId, '0'.repeat(64), now, now);

    const tmpAllowlistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yidot-allowlist-'));
    const allowlistPath = path.join(tmpAllowlistDir, 'mount-allowlist.json');
    fs.writeFileSync(
      allowlistPath,
      JSON.stringify({ version: 1, allowedRoots: [], blockedPatterns: [], nonHomeReadOnly: true }),
      'utf8',
    );
    const mountPolicy = new MountConfinementPolicy({ allowlistPath });

    const seenRunnerPrompts: string[] = [];
    const transport = new MeteredModelTransport();
    const proxy = new HostModelProxy({
      transport,
      security,
      invokeProvider: async (req) => {
        seenRunnerPrompts.push(req.prompt);
        return {
          text: `Echo from host proxy: ${req.prompt}`,
          inputTokens: 40,
          outputTokens: 12,
          cacheReadTokens: 0,
          reportedCostUsd: null,
        };
      },
    });
    await proxy.start();

    const launcher = new CodingProcessLauncher({ cliPath: runnerCliPath });
    const durableCalls: Array<{ sessionId: SessionId; content: string }> = [];
    const toolBroker = new HostToolBroker({ db, security, memory });

    const orchestrator = new TurnOrchestrator({
      db,
      security,
      dots,
      memory,
      snapshots,
      usage,
      audit,
      queue,
      modelProxy: proxy,
      codingLauncher: launcher,
      toolBroker,
      mountPolicy,
      durableExecute: async ({ sessionId, content }) => {
        durableCalls.push({ sessionId, content });
        return { kind: 'completed', receiptId: 'ir_mock_1', replyText: 'mock durable ok', answerEntryId: 'ent_1' };
      },
    });

    const gateway = new SingleTurnGateway({ security, orchestrator });
    const port = await gateway.listen(0);
    const baseUrl = `http://127.0.0.1:${port}`;

    cleanupFns.push(async () => {
      await gateway.close();
      await queue.stopAll();
      await proxy.close();
      db.close();
      fs.rmSync(tmpAllowlistDir, { recursive: true, force: true });
    });

    const adminCookie = security.issueSessionCookie(adminId, 60_000).cookieHeader;
    const memberCookie = security.issueSessionCookie(memberId, 60_000).cookieHeader;

    // 1. Missing cookie -> 401
    const unauth = await httpJson(`${baseUrl}/api/sessions/${codingSession}/messages`, {
      method: 'POST',
      body: { content: 'hello', requestId: 'r-0' },
    });
    expect(unauth.status).toBe(401);

    // 2. Cross-user access -> 404 anti-enumeration
    const crossUser = await httpJson(`${baseUrl}/api/sessions/${codingSession}/messages`, {
      method: 'POST',
      cookie: memberCookie,
      body: { content: 'steal', requestId: 'r-1' },
    });
    expect(crossUser.status).toBe(404);

    // 3. Non-admin host execution -> 403 HOST_EXECUTION_FORBIDDEN
    const memberHost = await httpJson(`${baseUrl}/api/sessions/${memberHostSession}/messages`, {
      method: 'POST',
      cookie: memberCookie,
      body: { content: 'run on host', requestId: 'r-2' },
    });
    expect(memberHost.status).toBe(403);
    expect(memberHost.json.code).toBe('HOST_EXECUTION_FORBIDDEN');

    // 4. Valid coding single turn via real runner-coding subprocess
    const codingRes = await httpJson(`${baseUrl}/api/sessions/${codingSession}/messages`, {
      method: 'POST',
      cookie: adminCookie,
      body: { content: 'hi yidot', requestId: 'r-3' },
    });
    expect(codingRes.status).toBe(200);
    expect(codingRes.json.engineKind).toBe('coding');
    expect(String(codingRes.json.replyText)).toContain('Echo from host proxy: hi yidot');
    expect(seenRunnerPrompts).toEqual(['hi yidot']);

    // Usage recorded honestly as unpriced (never $0)
    const summary = usage.summarize({ sessionId: codingSession });
    expect(summary.totalRuns).toBe(1);
    expect(summary.unpricedRuns).toBe(1);
    expect(summary.pricedRuns).toBe(0);

    // Snapshot is 'current', then becomes 'stale_profile' after Dot update
    const snap1 = await httpJson(`${baseUrl}/api/sessions/${codingSession}/snapshot`, {
      cookie: adminCookie,
    });
    expect(snap1.status).toBe(200);
    expect((snap1.json.preview as { freshness: string }).freshness).toBe('current');

    dots.update(dot.dotId, { prompts: { ...dot.prompts, soul: 'Updated soul.' } });
    const snap2 = await httpJson(`${baseUrl}/api/sessions/${codingSession}/snapshot`, {
      cookie: adminCookie,
    });
    expect((snap2.json.preview as { freshness: string }).freshness).toBe('stale_profile');

    // 5. Durable session dispatches to durable seam without touching coding launcher
    const durableRes = await httpJson(`${baseUrl}/api/sessions/${durableSession}/messages`, {
      method: 'POST',
      cookie: adminCookie,
      body: { content: 'long task', requestId: 'r-4' },
    });
    expect(durableRes.status).toBe(200);
    expect(durableRes.json.engineKind).toBe('durable');
    expect(durableCalls).toEqual([{ sessionId: durableSession, content: 'long task' }]);

    // 6. Invalid ephemeral token to HostModelProxy rejected with 401
    const badProxy = await fetch(`${proxy.baseUrl}/v1/complete`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer invalid_token_value',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ prompt: 'hijack' }),
    });
    expect(badProxy.status).toBe(401);

    // 7. Member succeeds in container mode via HostModelProxy (not blocked by admin-only host witness)
    const memberContainerRes = await httpJson(
      `${baseUrl}/api/sessions/${memberContainerSession}/messages`,
      {
        method: 'POST',
        cookie: memberCookie,
        body: { content: 'member container hello', requestId: 'r-5' },
      },
    );
    expect(memberContainerRes.status).toBe(200);
    expect(String(memberContainerRes.json.replyText)).toContain('member container hello');

    // 8. Broker spoofing: runner claiming admin's workspaceId MUST only search member's bound workspace
    const adminPrincipal = security.authenticateCookie(adminCookie, 'http');
    const memberPrincipal = security.authenticateCookie(memberCookie, 'http');
    memory.create(
      adminPrincipal,
      {
        origin: 'human_turn',
        workspaceId: hostWs,
        isHomeWorkspace: true,
        isDefaultDot: true,
        turnId: parseTurnId('turn-secret-seed'),
      },
      {
        kind: 'fact',
        title: 'Admin Secret',
        content: 'top-secret-alpha-token',
        provenance: { sourceType: 'web_user', observedAt: now },
      },
    );
    const spoofedOutcome = toolBroker.executeToolCall({
      actor: memberPrincipal,
      sessionId: memberContainerSession,
      workspaceId: memberContainerWs,
      allowedToolNames: DEFAULT_ALLOWED_TOOL_NAMES,
      toolName: 'memory.search',
      rawArgs: { query: 'top-secret-alpha-token', workspaceId: hostWs },
    });
    expect(spoofedOutcome).toEqual({ kind: 'ok', output: [] });
    const unknownOutcome = toolBroker.executeToolCall({
      actor: memberPrincipal,
      sessionId: memberContainerSession,
      workspaceId: memberContainerWs,
      allowedToolNames: DEFAULT_ALLOWED_TOOL_NAMES,
      toolName: 'shell.exec',
      rawArgs: { cmd: 'whoami' },
    });
    expect(unknownOutcome.kind).toBe('unknown_tool');
  });
});
