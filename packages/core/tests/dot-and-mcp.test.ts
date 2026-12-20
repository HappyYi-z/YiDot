import { afterEach, describe, expect, it } from 'vitest';
import {
  parseSessionId,
  parseUserId,
  parseWorkspaceId,
  YiDotError,
} from '@yidot/protocol';
import {
  DotRegistry,
  McpCatalog,
  McpServerPolicySchema,
} from '../src/capabilities/index.js';
import { CORE_MIGRATIONS, DatabaseContext } from '../src/db/index.js';
import { ApprovalLedger, SecretsVault, SecurityKernel } from '../src/security/index.js';

function seedBase() {
  const db = DatabaseContext.open({ path: ':memory:' });
  db.migrate(CORE_MIGRATIONS);
  const now = '2026-12-20T00:00:00.000Z';
  const adminId = parseUserId('u-admin');
  const memberId = parseUserId('u-member');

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
    keys: [{ keyId: 'k1', key: Buffer.alloc(32, 7) }],
  });
  const security = new SecurityKernel({ db, vault });
  const approvals = new ApprovalLedger({ db, vault });
  return { db, vault, security, approvals, adminId, memberId };
}

const openDbs: DatabaseContext[] = [];
afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
});

describe('L2 DotRegistry & McpCatalog (INV-L2-03, INV-L2-04, INV-L2-06)', () => {
  it('versions Dot prompts and downgrades host capabilities for non-active-admin users', () => {
    const { db, adminId, memberId } = seedBase();
    openDbs.push(db);
    const dots = new DotRegistry(db);

    const created = dots.create({
      ownerUserId: adminId,
      displayName: 'Alpha',
      isDefault: true,
      prompts: {
        identity: 'You are Alpha.',
        soul: 'Be concise.',
        workflow: 'Verify empirically.',
        tools: 'Use minimal tools.',
      },
      policy: {
        managedSkills: { mode: 'inherit' },
        hostSkills: { mode: 'custom', ids: ['host-ops'] },
        hostContextEnabled: true,
        allowedMcpServerIds: [],
        autoCompactEnabled: true,
      },
    });
    expect(created.version).toBe(1);

    const updated = dots.update(created.dotId, {
      displayName: 'Alpha v2',
      prompts: {
        ...created.prompts,
        soul: 'Be ultra concise.',
      },
    });
    expect(updated.version).toBe(2);
    expect(updated.identityHash).not.toBe(created.identityHash);
    expect(dots.listPromptVersions(created.dotId)).toHaveLength(2);

    // Active admin keeps host capabilities
    const adminEff = dots.resolveEffectiveDot(created.dotId, {
      userId: adminId,
      role: 'admin',
      status: 'active',
    });
    expect(adminEff.downgradedHostCapabilities).toBe(false);
    expect(adminEff.effectivePolicy.hostContextEnabled).toBe(true);
    expect(adminEff.effectivePolicy.hostSkills).toEqual({ mode: 'custom', ids: ['host-ops'] });

    // Member or disabled admin loses host capabilities cleanly
    const memberEff = dots.resolveEffectiveDot(created.dotId, {
      userId: memberId,
      role: 'member',
      status: 'active',
    });
    expect(memberEff.downgradedHostCapabilities).toBe(true);
    expect(memberEff.effectivePolicy.hostContextEnabled).toBe(false);
    expect(memberEff.effectivePolicy.hostSkills).toEqual({ mode: 'disabled' });
  });

  it('rejects wildcard MCP tool allowlists, encrypts secrets, detects name collisions and schema drift, and gates calls via ApprovalLedger', async () => {
    const { db, vault, security, approvals, adminId } = seedBase();
    openDbs.push(db);
    const dots = new DotRegistry(db);
    const dot = dots.create({
      ownerUserId: adminId,
      displayName: 'McpDot',
      isDefault: true,
      prompts: { identity: 'id', soul: 's', workflow: 'w', tools: 't' },
      policy: {
        managedSkills: { mode: 'inherit' },
        hostSkills: { mode: 'disabled' },
        hostContextEnabled: false,
        allowedMcpServerIds: [],
        autoCompactEnabled: false,
      },
    });
    const workspaceId = parseWorkspaceId('w-mcp-1');
    const sessionId = parseSessionId('s-mcp-1');
    const now = '2026-12-20T00:00:00.000Z';
    db.prepareCached(
      `INSERT INTO workspaces(id, owner_user_id, dot_id, name, dir_name, execution_mode, is_home, onboarding_state, memory_store_revision, created_at, updated_at)
       VALUES (?, ?, ?, 'Home', 'home-mcp-1', 'container', 1, 'pending', 0, ?, ?)`,
    ).run(workspaceId, adminId, dot.dotId, now, now);
    db.prepareCached(
      `INSERT INTO sessions(id, workspace_id, owner_user_id, title, engine_kind, runtime_state, config_fingerprint, runtime_revision, fence_epoch, created_at, updated_at)
       VALUES (?, ?, ?, 'Main', 'coding', 'ready', ?, 1, 0, ?, ?)`,
    ).run(sessionId, workspaceId, adminId, 'f'.repeat(64), now, now);

    // Wildcard rejected
    expect(() =>
      McpServerPolicySchema.parse({ allowedToolNames: ['*'], requestTimeoutMs: 5_000 }),
    ).toThrow();

    const catalog = new McpCatalog({ db, vault, approvals });
    const s1 = catalog.registerServer({
      ownerUserId: adminId,
      scope: 'user',
      workspaceId: null,
      name: 'github',
      enabled: true,
      shared: false,
      config: { transport: 'streamable-http', url: 'https://mcp.example.com/github' },
      secrets: { token: 'ghp_secret_123' },
      policy: {
        allowedToolNames: ['list_issues', 'create_issue'],
        requireApprovalTools: ['create_issue'],
        requestTimeoutMs: 5_000,
      },
    });

    // Secret must be encrypted in SQLite
    const rawRow = db
      .prepareCached('SELECT secrets_ciphertext FROM mcp_servers WHERE id = ?')
      .get(s1.serverId) as { secrets_ciphertext: string };
    expect(rawRow.secrets_ciphertext).not.toContain('ghp_secret_123');
    expect(rawRow.secrets_ciphertext.startsWith('v1:')).toBe(true);

    // Duplicate server name + tool collision fails closed
    const s2 = catalog.registerServer({
      ownerUserId: adminId,
      scope: 'user',
      workspaceId: null,
      name: 'github',
      enabled: true,
      shared: false,
      config: { transport: 'streamable-http', url: 'https://mcp.example.com/github-dup' },
      policy: {
        allowedToolNames: ['list_issues'],
        requireApprovalTools: [],
        requestTimeoutMs: 5_000,
      },
    });

    const dupManifest = catalog.resolveManifest([s1.serverId, s2.serverId], {
      [s1.serverId]: [{ name: 'list_issues', description: 'List', inputJsonSchema: { type: 'object' } }],
      [s2.serverId]: [{ name: 'list_issues', description: 'Dup', inputJsonSchema: { type: 'object' } }],
    });
    expect(dupManifest.conflicts.length).toBeGreaterThanOrEqual(1);

    // Valid manifest + schema drift check
    const manifest = catalog.resolveManifest([s1.serverId], {
      [s1.serverId]: [
        { name: 'list_issues', description: 'List', inputJsonSchema: { type: 'object', properties: {} } },
        { name: 'create_issue', description: 'Create', inputJsonSchema: { type: 'object', properties: { title: { type: 'string' } } } },
        { name: 'delete_repo', description: 'Forbidden', inputJsonSchema: { type: 'object' } },
      ],
    });
    const binding = manifest.servers[0]?.tools.find((t) => t.originalName === 'create_issue');
    expect(binding).toBeDefined();
    // delete_repo excluded by explicit allowlist
    expect(manifest.servers[0]?.tools.some((t) => t.originalName === 'delete_repo')).toBe(false);

    // Schema drift fails closed
    let retired = false;
    await expect(
      catalog.invokeTool({
        binding: binding!,
        currentSchema: { type: 'object', properties: { title: { type: 'number' } } },
        args: { title: 'x' },
        sessionId,
        ownerUserId: adminId,
        onRetireConnection: () => {
          retired = true;
        },
        execute: async () => ({ ok: true }),
      }),
    ).rejects.toThrow(YiDotError);
    expect(retired).toBe(true);

    // Approval-gated invocation runs through L6 ApprovalLedger
    const cookie = security.issueSessionCookie(adminId, 60_000);
    const principal = security.authenticateCookie(cookie.cookieHeader, 'http');
    const proposed = approvals.proposeApproval({
      ownerUserId: adminId,
      sessionId,
      operation: {
        kind: 'mcp.call',
        serverId: s1.serverId,
        toolName: 'create_issue',
        registeredName: 'github.create_issue',
      },
      targetDescriptor: 'github.create_issue',
      sourceRuntime: 'coding',
      sourceKey: 'call-1',
      argumentsPayload: { title: 'Bug' },
      expiresAt: '2026-12-30T00:00:00.000Z',
    });
    const authAp = security.authorizeResource(principal, { kind: 'approval', id: proposed.approvalId }, 'decide');
    approvals.decideApproval(authAp, {
      requestId: 'dec-1',
      parametersDigest: proposed.parametersDigest,
      decision: 'approve',
    });

    let executedCount = 0;
    const result = await catalog.invokeTool({
      binding: binding!,
      currentSchema: binding!.inputJsonSchema,
      args: { title: 'Bug' },
      sessionId,
      ownerUserId: adminId,
      approvalId: proposed.approvalId,
      fenceEpoch: proposed.fenceEpoch,
      onRetireConnection: () => undefined,
      execute: async () => {
        executedCount += 1;
        return { issueNumber: 42 };
      },
    });
    expect(executedCount).toBe(1);
    expect(result).toEqual({ issueNumber: 42 });
  });
});
