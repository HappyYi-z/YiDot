import { afterEach, describe, expect, it } from 'vitest';
import {
  ApprovalLedger,
  CORE_MIGRATIONS,
  DatabaseContext,
  DotRegistry,
  SecretsVault,
  SecurityKernel,
} from '@yidot/core';
import {
  parseDotId,
  parseSessionId,
  parseUserId,
  parseUtcIsoTimestamp,
  parseWorkspaceId,
  toUtcIsoTimestamp,
} from '@yidot/protocol';
import { HandoffService } from '@yidot/runtime-durable';
import { ChannelRouter } from '../src/channels/channel-router.js';
import { MockChannelAdapter } from '../src/channels/mock-adapter.js';
import { RoomService } from '../src/rooms/room-service.js';
import type { ChannelTurnContext, NormalizedInboundMessage } from '../src/types.js';

const openDbs: DatabaseContext[] = [];
afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
});

function seedWorld() {
  const db = DatabaseContext.open({ path: ':memory:' });
  openDbs.push(db);
  db.migrate(CORE_MIGRATIONS);

  const now = new Date('2026-12-21T00:00:00.000Z');
  const nowIso = toUtcIsoTimestamp(now);
  const clock = { now: () => now };
  const vault = new SecretsVault({
    activeKeyId: 'k1',
    keys: [{ keyId: 'k1', key: Buffer.alloc(32, 11) }],
    clock,
  });
  const security = new SecurityKernel({ db, vault, clock });
  const approvals = new ApprovalLedger({ db, vault, clock });
  const dots = new DotRegistry(db, { now: clock.now });
  const handoffs = new HandoffService(db, clock.now);

  const aliceId = parseUserId('u-alice');
  const bobId = parseUserId('u-bob');
  db.prepareCached(
    `INSERT INTO users(id, username, display_name, password_hash, role, status, permissions_json, created_at, updated_at)
     VALUES (?, 'alice', 'Alice', 'h', 'admin', 'active', '[]', ?, ?)`,
  ).run(aliceId, nowIso, nowIso);
  db.prepareCached(
    `INSERT INTO users(id, username, display_name, password_hash, role, status, permissions_json, created_at, updated_at)
     VALUES (?, 'bob', 'Bob', 'h', 'member', 'active', '[]', ?, ?)`,
  ).run(bobId, nowIso, nowIso);

  const dot = dots.create({
    dotId: parseDotId('d-alice'),
    ownerUserId: aliceId,
    displayName: 'AliceDot',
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
  const wsId = parseWorkspaceId('w-alice');
  const sessionId = parseSessionId('s-alice');
  db.prepareCached(
    `INSERT INTO workspaces(id, owner_user_id, dot_id, name, dir_name, execution_mode, is_home, onboarding_state, memory_store_revision, created_at, updated_at)
     VALUES (?, ?, ?, 'Home', 'home-alice', 'container', 1, 'pending', 0, ?, ?)`,
  ).run(wsId, aliceId, dot.dotId, nowIso, nowIso);
  db.prepareCached(
    `INSERT INTO sessions(id, workspace_id, owner_user_id, title, engine_kind, runtime_state, config_fingerprint, runtime_revision, fence_epoch, created_at, updated_at)
     VALUES (?, ?, ?, 'Main', 'coding', 'ready', ?, 1, 0, ?, ?)`,
  ).run(sessionId, wsId, aliceId, '0'.repeat(64), nowIso, nowIso);

  const alice = security.authenticateCookie(security.issueSessionCookie(aliceId, 60_000).cookieHeader, 'http');
  const bob = security.authenticateCookie(security.issueSessionCookie(bobId, 60_000).cookieHeader, 'http');
  return { db, vault, security, approvals, handoffs, alice, bob, aliceId, bobId, dot, wsId, sessionId, nowIso };
}

describe('L1 ChannelRouter & MockChannelAdapter (INV-L1-03, Outbox C6)', () => {
  it('encrypts credentials, enforces activation/audience, locks channel owner once, and converges sending crashes to uncertain', async () => {
    const w = seedWorld();
    const receivedTurns: Array<{ ctx: ChannelTurnContext; text: string }> = [];
    const adapter = new MockChannelAdapter('mock-im');
    const router = new ChannelRouter({
      db: w.db,
      vault: w.vault,
      security: w.security,
      onInboundTurn: async ({ channelContext, text }) => {
        receivedTurns.push({ ctx: channelContext, text });
      },
    });
    router.registerAdapter(adapter);

    const account = router.registerAccount(w.alice, {
      provider: 'mock-im',
      displayName: 'Mock Bot',
      defaultWorkspaceId: w.wsId,
      credentials: { botToken: 'super-secret-im-token' },
    });

    // Verify encrypted at rest
    const rawCreds = w.db
      .prepareCached('SELECT credentials_ciphertext FROM channel_accounts WHERE id = ?')
      .get(account.channelAccountId) as { credentials_ciphertext: string };
    expect(rawCreds.credentials_ciphertext).not.toContain('super-secret-im-token');
    expect(rawCreds.credentials_ciphertext.startsWith('v1:')).toBe(true);

    router.bindChannel(w.alice, {
      channelAccountId: account.channelAccountId,
      externalAddress: 'group:123',
      workspaceId: w.wsId,
      sessionId: w.sessionId,
      routingMode: 'single_session',
      activationMode: 'when_mentioned',
      audienceMode: 'owner_only',
      ownerExternalId: 'ext-owner',
    });

    const baseMsg: Omit<NormalizedInboundMessage, 'externalMessageId' | 'mentionedBot' | 'senderExternalId'> = {
      provider: 'mock-im',
      channelAccountId: account.channelAccountId,
      externalAddress: 'group:123',
      senderDisplayName: 'Alice',
      isGroupChat: true,
      text: 'ping',
      timestamp: w.nowIso,
    };

    // Unmentioned group chat ignored
    await router.handleInbound({ ...baseMsg, externalMessageId: 'm1', mentionedBot: false, senderExternalId: 'ext-owner' });
    // Non-owner ignored
    await router.handleInbound({ ...baseMsg, externalMessageId: 'm2', mentionedBot: true, senderExternalId: 'stranger' });
    // Valid owner mention accepted and locks channel_owner_address once
    await router.handleInbound({ ...baseMsg, externalMessageId: 'm3', mentionedBot: true, senderExternalId: 'ext-owner' });
    expect(receivedTurns).toHaveLength(1);
    expect(JSON.stringify(receivedTurns[0]?.ctx)).not.toContain('super-secret-im-token');

    // Owner address cannot be overwritten once locked
    expect(router.setChannelOwnerOnce(w.sessionId, 'group:other')).toBe('group:123');

    // Normal outbox send: pending -> claimed -> sending -> delivered
    router.enqueueOutbound({
      channelAccountId: account.channelAccountId,
      idempotencyKey: 'out-ok-1',
      externalAddress: 'group:123',
      text: 'hello',
    });
    const deliveredStats = await router.relayPendingOutbox();
    expect(deliveredStats.delivered).toBe(1);
    expect(adapter.sentEnvelopes).toHaveLength(1);

    // Send error after leaving host -> converges to 'uncertain', NEVER auto-resent (Counterexample C6)
    adapter.sendBehavior = 'throw';
    router.enqueueOutbound({
      channelAccountId: account.channelAccountId,
      idempotencyKey: 'out-boom-1',
      externalAddress: 'group:123',
      text: 'maybe sent',
    });
    const failStats = await router.relayPendingOutbox();
    expect(failStats.uncertain).toBe(1);

    adapter.sendBehavior = 'ok';
    const retryStats = await router.relayPendingOutbox();
    expect(retryStats.delivered).toBe(0);
    expect(adapter.sentEnvelopes).toHaveLength(1);

    const row = w.db
      .prepareCached('SELECT status FROM channel_deliveries WHERE idempotency_key = ?')
      .get('out-boom-1') as { status: string };
    expect(row.status).toBe('uncertain');
  });
});

describe('L1 RoomService & L5 HandoffService integration', () => {
  it('enforces ACL, creates grant-scoped handoffs, and preserves handoff origin after room deletion', () => {
    const w = seedWorld();
    const rooms = new RoomService({
      db: w.db,
      security: w.security,
      approvals: w.approvals,
      handoffs: w.handoffs,
    });

    const room = rooms.createRoom(w.alice, {
      workspaceId: w.wsId,
      name: 'Design Room',
      description: 'Internal design discussion',
    });

    // Cross-user access -> 404 anti-enumeration
    expect(() => rooms.listMessages(w.bob, room.roomId)).toThrow(/not found/i);

    rooms.addMember(w.alice, room.roomId, { memberKind: 'dot', memberId: w.dot.dotId, role: 'participant' });
    const msg = rooms.postMessage(w.alice, room.roomId, { content: 'Delegate this task' });
    expect(rooms.listMessages(w.alice, room.roomId)).toHaveLength(1);

    const handoff = rooms.createHandoffToDot(w.alice, room.roomId, {
      targetDotId: w.dot.dotId,
      sourceMessageId: msg.id,
      allowedTools: ['memory.search'],
      maxCalls: 3,
      expiresAt: parseUtcIsoTimestamp('2026-12-30T00:00:00.000Z'),
    });
    expect(handoff.originKind).toBe('room');
    expect(handoff.originId).toBe(room.roomId);

    // Deleting the room MUST NOT delete or downgrade the handoff origin
    w.db.prepareCached('DELETE FROM rooms WHERE id = ?').run(room.roomId);
    const preserved = w.handoffs.getById(handoff.handoffId);
    expect(preserved?.originKind).toBe('room');
    expect(preserved?.originId).toBe(room.roomId);
  });
});
