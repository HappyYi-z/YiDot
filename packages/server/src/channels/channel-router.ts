import crypto from 'node:crypto';
import type { AuthPrincipal, DatabaseContext, SecretsVault, SecurityKernel } from '@yidot/core';
import {
  ChannelAccountIdSchema,
  ChannelActivationModeSchema,
  ChannelAudienceModeSchema,
  ChannelBindingIdSchema,
  ChannelRoutingModeSchema,
  SessionIdSchema,
  UserIdSchema,
  WorkspaceIdSchema,
  YiDotError,
  parseChannelAccountId,
  parseChannelBindingId,
  toUtcIsoTimestamp,
  type ChannelAccountId,
  type ChannelBindingId,
  type SessionId,
  type UserId,
  type WorkspaceId,
} from '@yidot/protocol';
import { z } from 'zod';
import type {
  ChannelAdapter,
  ChannelTurnContext,
  NormalizedInboundMessage,
  OutboundChannelEnvelope,
} from '../types.js';

const AccountRowSchema = z.object({
  id: ChannelAccountIdSchema,
  owner_user_id: UserIdSchema,
  provider: z.string(),
  display_name: z.string(),
  default_workspace_id: WorkspaceIdSchema.nullable(),
  enabled: z.number().int(),
});

const BindingRowSchema = z.object({
  id: ChannelBindingIdSchema,
  owner_user_id: UserIdSchema,
  channel_account_id: ChannelAccountIdSchema,
  external_address: z.string(),
  workspace_id: WorkspaceIdSchema,
  session_id: SessionIdSchema.nullable(),
  routing_mode: ChannelRoutingModeSchema,
  activation_mode: ChannelActivationModeSchema,
  audience_mode: ChannelAudienceModeSchema,
  owner_external_id: z.string().nullable(),
});

const DeliveryRowSchema = z.object({
  id: z.string(),
  channel_account_id: ChannelAccountIdSchema,
  idempotency_key: z.string(),
  external_address: z.string(),
  payload_json: z.string(),
  provider: z.string(),
});

const PayloadJsonSchema = z.object({
  text: z.string(),
  replyToMessageId: z.string().optional(),
});

export interface RegisterChannelAccountInput {
  readonly provider: string;
  readonly displayName: string;
  readonly defaultWorkspaceId?: WorkspaceId | null;
  readonly credentials: Readonly<Record<string, string>>;
}

export interface BindChannelInput {
  readonly channelAccountId: ChannelAccountId;
  readonly externalAddress: string;
  readonly workspaceId: WorkspaceId;
  readonly sessionId?: SessionId | null;
  readonly routingMode: z.infer<typeof ChannelRoutingModeSchema>;
  readonly activationMode: z.infer<typeof ChannelActivationModeSchema>;
  readonly audienceMode: z.infer<typeof ChannelAudienceModeSchema>;
  readonly ownerExternalId?: string | null;
}

export interface InboundTurnPayload {
  readonly ownerUserId: UserId;
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId | null;
  readonly channelContext: ChannelTurnContext;
  readonly text: string;
  readonly senderDisplayName: string;
}

export interface OutboxRelayStats {
  readonly delivered: number;
  readonly uncertain: number;
  readonly skipped: number;
}

export interface ChannelRouterOptions {
  readonly db: DatabaseContext;
  readonly vault: SecretsVault;
  readonly security: SecurityKernel;
  readonly onInboundTurn?: (input: InboundTurnPayload) => Promise<void>;
  readonly leaseOwner?: string;
  readonly now?: () => Date;
}

/**
 * Credential-free channel router & transactional outbox relay (INV-L1-03, Counterexample C6):
 * - First external native channel locks `sessions.channel_owner_address` permanently.
 * - Outbox atomically transitions `pending -> claimed -> sending` BEFORE network send;
 *   any failure/crash after `sending` converges to `uncertain` (never auto-resent).
 */
export class ChannelRouter {
  private readonly db: DatabaseContext;
  private readonly vault: SecretsVault;
  private readonly security: SecurityKernel;
  private readonly onInboundTurn: ChannelRouterOptions['onInboundTurn'];
  private readonly leaseOwner: string;
  private readonly now: () => Date;
  private readonly adapters = new Map<string, ChannelAdapter>();

  constructor(options: ChannelRouterOptions) {
    this.db = options.db;
    this.vault = options.vault;
    this.security = options.security;
    this.onInboundTurn = options.onInboundTurn;
    this.leaseOwner = options.leaseOwner ?? `host:${process.pid}`;
    this.now = options.now ?? (() => new Date());
  }

  registerAdapter(adapter: ChannelAdapter): void {
    this.adapters.set(adapter.provider, adapter);
  }

  async connectAll(): Promise<void> {
    for (const adapter of this.adapters.values()) {
      await adapter.connect(async (msg) => {
        await this.handleInbound(msg);
      });
    }
  }

  async pauseAllInbound(): Promise<void> {
    for (const adapter of this.adapters.values()) {
      await adapter.pauseInbound();
    }
  }

  async disconnectAll(): Promise<void> {
    for (const adapter of this.adapters.values()) {
      await adapter.disconnect();
    }
  }

  registerAccount(actor: AuthPrincipal, input: RegisterChannelAccountInput): {
    readonly channelAccountId: ChannelAccountId;
    readonly provider: string;
    readonly displayName: string;
  } {
    const accountId = parseChannelAccountId(`cacc_${crypto.randomUUID()}`);
    const nowIso = toUtcIsoTimestamp(this.now());
    const ciphertext = this.vault.seal(
      { ownerUserId: actor.userId, recordId: accountId, purpose: 'channel.credentials' },
      input.credentials,
    );
    this.db.transaction(() => {
      this.db
        .prepareCached(
          `INSERT INTO channel_accounts(id, owner_user_id, provider, display_name, default_workspace_id, credentials_ciphertext, enabled, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(accountId, actor.userId, input.provider, input.displayName, input.defaultWorkspaceId ?? null, ciphertext, nowIso, nowIso);
    }, 'immediate');
    return Object.freeze({ channelAccountId: accountId, provider: input.provider, displayName: input.displayName });
  }

  bindChannel(actor: AuthPrincipal, input: BindChannelInput): { readonly bindingId: ChannelBindingId } {
    this.security.authorizeResource(actor, { kind: 'channel_account', id: input.channelAccountId }, 'modify');
    this.security.authorizeResource(actor, { kind: 'workspace', id: input.workspaceId }, 'modify');
    if (input.sessionId !== undefined && input.sessionId !== null) {
      this.security.authorizeResource(actor, { kind: 'session', id: input.sessionId }, 'modify');
    }
    const bindingId = parseChannelBindingId(`cbnd_${crypto.randomUUID()}`);
    const nowIso = toUtcIsoTimestamp(this.now());
    this.db.transaction(() => {
      this.db
        .prepareCached(
          `INSERT INTO channel_bindings(id, owner_user_id, channel_account_id, external_address, workspace_id, session_id, routing_mode, activation_mode, audience_mode, owner_external_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          bindingId, actor.userId, input.channelAccountId, input.externalAddress, input.workspaceId,
          input.sessionId ?? null, input.routingMode, input.activationMode, input.audienceMode,
          input.ownerExternalId ?? null, nowIso, nowIso,
        );
    }, 'immediate');
    return Object.freeze({ bindingId });
  }

  /** Locks `sessions.channel_owner_address` once; subsequent calls return the original owner unchanged. */
  setChannelOwnerOnce(sessionId: SessionId, externalAddress: string): string {
    return this.db.transaction(() => {
      const existingRaw: unknown = this.db
        .prepareCached('SELECT channel_owner_address FROM sessions WHERE id = ?')
        .get(sessionId);
      if (existingRaw === undefined) throw new YiDotError('NOT_FOUND', 'Session not found', 404);
      const existing = z.object({ channel_owner_address: z.string().nullable() }).parse(existingRaw);
      if (existing.channel_owner_address !== null) return existing.channel_owner_address;
      this.db
        .prepareCached('UPDATE sessions SET channel_owner_address = ?, updated_at = ? WHERE id = ? AND channel_owner_address IS NULL')
        .run(externalAddress, toUtcIsoTimestamp(this.now()), sessionId);
      return externalAddress;
    }, 'immediate');
  }

  async handleInbound(message: NormalizedInboundMessage): Promise<boolean> {
    const accRaw: unknown = this.db
      .prepareCached('SELECT id, owner_user_id, provider, display_name, default_workspace_id, enabled FROM channel_accounts WHERE id = ?')
      .get(message.channelAccountId);
    if (accRaw === undefined) return false;
    const acc = AccountRowSchema.parse(accRaw);
    if (acc.enabled !== 1 || acc.provider !== message.provider) return false;

    const bindRaw: unknown = this.db
      .prepareCached(
        `SELECT id, owner_user_id, channel_account_id, external_address, workspace_id, session_id, routing_mode, activation_mode, audience_mode, owner_external_id
         FROM channel_bindings WHERE channel_account_id = ? AND external_address = ?`,
      )
      .get(message.channelAccountId, message.externalAddress);
    if (bindRaw === undefined) return false;
    const binding = BindingRowSchema.parse(bindRaw);

    if (binding.activation_mode === 'disabled') return false;
    if (binding.activation_mode === 'when_mentioned' && message.isGroupChat && !message.mentionedBot) return false;
    if (binding.audience_mode === 'owner_only' && binding.owner_external_id !== message.senderExternalId) return false;

    if (binding.session_id !== null) {
      this.setChannelOwnerOnce(binding.session_id, message.externalAddress);
    }
    const channelContext: ChannelTurnContext = Object.freeze({
      provider: message.provider,
      channelAccountId: message.channelAccountId,
      bindingId: binding.id,
      externalAddress: message.externalAddress,
      messageId: message.externalMessageId,
      senderExternalId: message.senderExternalId,
      isGroupChat: message.isGroupChat,
    });
    if (this.onInboundTurn !== undefined) {
      await this.onInboundTurn({
        ownerUserId: binding.owner_user_id,
        workspaceId: binding.workspace_id,
        sessionId: binding.session_id,
        channelContext,
        text: message.text,
        senderDisplayName: message.senderDisplayName,
      });
    }
    return true;
  }

  enqueueOutbound(input: {
    readonly channelAccountId: ChannelAccountId;
    readonly idempotencyKey: string;
    readonly externalAddress: string;
    readonly text: string;
    readonly turnId?: string;
    readonly replyToMessageId?: string;
  }): { readonly deliveryId: string } {
    const deliveryId = `cdel_${crypto.randomUUID()}`;
    const nowIso = toUtcIsoTimestamp(this.now());
    const payload = JSON.stringify({
      text: input.text,
      ...(input.replyToMessageId !== undefined ? { replyToMessageId: input.replyToMessageId } : {}),
    });
    this.db.transaction(() => {
      this.db
        .prepareCached(
          `INSERT OR IGNORE INTO channel_deliveries(id, channel_account_id, direction, idempotency_key, external_address, turn_id, payload_json, status, attempt, revision, created_at, updated_at)
           VALUES (?, ?, 'outbound', ?, ?, ?, ?, 'pending', 0, 1, ?, ?)`,
        )
        .run(deliveryId, input.channelAccountId, input.idempotencyKey, input.externalAddress, input.turnId ?? null, payload, nowIso, nowIso);
    }, 'immediate');
    return { deliveryId };
  }

  recoverStaleOutbox(): number {
    const nowIso = toUtcIsoTimestamp(this.now());
    const info = this.db
      .prepareCached(
        `UPDATE channel_deliveries SET status = 'uncertain', error_text = 'crash_while_sending', updated_at = ?
         WHERE direction = 'outbound' AND status = 'sending'`,
      )
      .run(nowIso);
    return Number(info.changes);
  }

  async relayPendingOutbox(limit = 32): Promise<OutboxRelayStats> {
    const nowIso = toUtcIsoTimestamp(this.now());
    const leaseExpires = toUtcIsoTimestamp(new Date(this.now().getTime() + 30_000));
    const claimed = this.db.transaction(() => {
      const rows = this.db
        .prepareCached(
          `SELECT d.id, d.channel_account_id, d.idempotency_key, d.external_address, d.payload_json, a.provider
           FROM channel_deliveries d JOIN channel_accounts a ON a.id = d.channel_account_id
           WHERE d.direction = 'outbound' AND d.status = 'pending' ORDER BY d.created_at ASC LIMIT ?`,
        )
        .all(Math.max(1, Math.min(limit, 100)));
      const out: z.infer<typeof DeliveryRowSchema>[] = [];
      for (const raw of rows) {
        const row = DeliveryRowSchema.parse(raw);
        const upd = this.db
          .prepareCached(
            `UPDATE channel_deliveries SET status = 'claimed', lease_owner = ?, lease_expires_at = ?, revision = revision + 1, updated_at = ?
             WHERE id = ? AND status = 'pending'`,
          )
          .run(this.leaseOwner, leaseExpires, nowIso, row.id);
        if (upd.changes === 1) out.push(row);
      }
      return out;
    }, 'immediate');

    let delivered = 0;
    let uncertain = 0;
    let skipped = 0;
    for (const row of claimed) {
      const adapter = this.adapters.get(row.provider);
      if (adapter === undefined) {
        skipped += 1;
        this.db.prepareCached(`UPDATE channel_deliveries SET status = 'pending', lease_owner = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND status = 'claimed'`)
          .run(toUtcIsoTimestamp(this.now()), row.id);
        continue;
      }
      const parsedPayload = PayloadJsonSchema.parse(JSON.parse(row.payload_json));
      // Write 'sending' BEFORE external bytes leave the host (Counterexample C6).
      this.db.prepareCached(`UPDATE channel_deliveries SET status = 'sending', attempt = attempt + 1, revision = revision + 1, updated_at = ? WHERE id = ? AND status = 'claimed'`)
        .run(toUtcIsoTimestamp(this.now()), row.id);
      const envelope: OutboundChannelEnvelope = {
        deliveryId: row.id,
        idempotencyKey: row.idempotency_key,
        channelAccountId: row.channel_account_id,
        externalAddress: row.external_address,
        text: parsedPayload.text,
        ...(parsedPayload.replyToMessageId !== undefined ? { replyToMessageId: parsedPayload.replyToMessageId } : {}),
      };
      try {
        const res = await adapter.send(envelope);
        this.db.prepareCached(`UPDATE channel_deliveries SET status = 'delivered', provider_message_id = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND status = 'sending'`)
          .run(res.providerMessageId, toUtcIsoTimestamp(this.now()), row.id);
        delivered += 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'send_error';
        this.db.prepareCached(`UPDATE channel_deliveries SET status = 'uncertain', error_text = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND status = 'sending'`)
          .run(msg.slice(0, 512), toUtcIsoTimestamp(this.now()), row.id);
        uncertain += 1;
      }
    }
    return { delivered, uncertain, skipped };
  }
}
