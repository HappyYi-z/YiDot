import crypto from 'node:crypto';
import {
  McpServerIdSchema,
  UserIdSchema,
  WorkspaceIdSchema,
  YiDotError,
  parseMcpServerId,
  toUtcIsoTimestamp,
  type ApprovalId,
  type FenceEpoch,
  type McpServerId,
  type SessionId,
  type UserId,
  type WorkspaceId,
} from '@yidot/protocol';
import { z } from 'zod';
import type { DatabaseContext } from '../db/index.js';
import {
  canonicalJson,
  computeSha256Hex,
  type ApprovalLedger,
  type SecretsVault,
} from '../security/index.js';
import {
  McpServerConfigSchema,
  McpServerPolicySchema,
  type McpManifest,
  type McpServerConfig,
  type McpServerPolicy,
  type McpToolBinding,
  type McpToolDescriptor,
} from './types.js';

const McpServerRowSchema = z.object({
  id: McpServerIdSchema,
  owner_user_id: UserIdSchema.nullable(),
  scope: z.enum(['system', 'user', 'workspace']),
  workspace_id: WorkspaceIdSchema.nullable(),
  name: z.string().min(1),
  transport: z.enum(['stdio', 'streamable-http']),
  enabled: z.number().int(),
  shared: z.number().int(),
  config_json: z.string(),
  secrets_ciphertext: z.string().nullable(),
  policy_json: z.string(),
});

export interface RegisterMcpServerInput {
  readonly serverId?: McpServerId;
  readonly ownerUserId: UserId | null;
  readonly scope: 'system' | 'user' | 'workspace';
  readonly workspaceId: WorkspaceId | null;
  readonly name: string;
  readonly enabled: boolean;
  readonly shared: boolean;
  readonly config: McpServerConfig;
  readonly secrets?: Readonly<Record<string, string>>;
  readonly policy: McpServerPolicy;
}

export interface McpServerRecord {
  readonly serverId: McpServerId;
  readonly ownerUserId: UserId | null;
  readonly scope: 'system' | 'user' | 'workspace';
  readonly workspaceId: WorkspaceId | null;
  readonly name: string;
  readonly transport: 'stdio' | 'streamable-http';
  readonly enabled: boolean;
  readonly shared: boolean;
  readonly config: McpServerConfig;
  readonly policy: McpServerPolicy;
}

export interface InvokeMcpToolInput {
  readonly binding: McpToolBinding;
  readonly currentSchema: Readonly<Record<string, unknown>>;
  readonly args: Record<string, unknown>;
  readonly sessionId: SessionId;
  readonly ownerUserId: UserId;
  readonly approvalId?: ApprovalId;
  readonly fenceEpoch?: FenceEpoch;
  readonly onRetireConnection: () => void;
  readonly execute: (args: Record<string, unknown>) => Promise<unknown>;
}

export class McpCatalog {
  private readonly db: DatabaseContext;
  private readonly vault: SecretsVault;
  private readonly approvals: ApprovalLedger;
  private readonly now: () => Date;

  constructor(options: {
    readonly db: DatabaseContext;
    readonly vault: SecretsVault;
    readonly approvals: ApprovalLedger;
    readonly now?: () => Date;
  }) {
    this.db = options.db;
    this.vault = options.vault;
    this.approvals = options.approvals;
    this.now = options.now ?? (() => new Date());
  }

  registerServer(input: RegisterMcpServerInput): McpServerRecord {
    const config = McpServerConfigSchema.parse(input.config);
    const policy = McpServerPolicySchema.parse(input.policy);
    const serverId = input.serverId ?? parseMcpServerId(`mcp_${crypto.randomUUID()}`);
    const nowIso = toUtcIsoTimestamp(this.now());

    const secretsCiphertext =
      input.secrets !== undefined
        ? this.vault.seal(
            {
              ownerUserId: input.ownerUserId ?? 'system',
              recordId: serverId,
              purpose: 'mcp.secrets',
            },
            input.secrets,
          )
        : null;

    this.db.transaction(() => {
      this.db
        .prepareCached(
          `INSERT INTO mcp_servers(
             id, owner_user_id, scope, workspace_id, name, transport, enabled, shared,
             config_json, secrets_ciphertext, policy_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          serverId,
          input.ownerUserId,
          input.scope,
          input.workspaceId,
          input.name,
          config.transport,
          input.enabled ? 1 : 0,
          input.shared ? 1 : 0,
          canonicalJson(config),
          secretsCiphertext,
          canonicalJson(policy),
          nowIso,
          nowIso,
        );
    }, 'immediate');

    return Object.freeze({
      serverId,
      ownerUserId: input.ownerUserId,
      scope: input.scope,
      workspaceId: input.workspaceId,
      name: input.name,
      transport: config.transport,
      enabled: input.enabled,
      shared: input.shared,
      config,
      policy,
    });
  }

  resolveManifest(
    serverIds: readonly McpServerId[],
    discoveredToolsByServer: Readonly<Record<string, readonly McpToolDescriptor[]>>,
  ): McpManifest {
    const seenRegisteredNames = new Set<string>();
    const conflicts: string[] = [];
    const missingServerIds: McpServerId[] = [];
    const servers: McpManifest['servers'][number][] = [];

    for (const serverId of [...serverIds].sort()) {
      const raw: unknown = this.db
        .prepareCached(
          `SELECT id, owner_user_id, scope, workspace_id, name, transport, enabled, shared,
                  config_json, secrets_ciphertext, policy_json
           FROM mcp_servers WHERE id = ?`,
        )
        .get(serverId);
      if (raw === undefined) {
        missingServerIds.push(serverId);
        continue;
      }
      const row = McpServerRowSchema.parse(raw);
      if (row.enabled !== 1) continue;

      const parsedPolicy: unknown = JSON.parse(row.policy_json);
      const policy = McpServerPolicySchema.parse(parsedPolicy);
      const allowSet = new Set(policy.allowedToolNames);
      const approvalSet = new Set(policy.requireApprovalTools);
      const discovered = discoveredToolsByServer[serverId] ?? [];
      const tools: McpToolBinding[] = [];

      for (const tool of [...discovered].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
        if (!allowSet.has(tool.name)) continue;
        const registeredName = `${row.name}.${tool.name}`;
        if (seenRegisteredNames.has(registeredName)) {
          conflicts.push(`Duplicate MCP tool name: ${registeredName}`);
          continue;
        }
        seenRegisteredNames.add(registeredName);
        const inputSchemaDigest = computeSha256Hex(canonicalJson(tool.inputJsonSchema));
        tools.push({
          serverId: row.id,
          serverName: row.name,
          originalName: tool.name,
          registeredName,
          description: tool.description,
          requireApproval: approvalSet.has(tool.name),
          inputJsonSchema: tool.inputJsonSchema,
          inputSchemaDigest,
        });
      }

      const definitionDigest = computeSha256Hex(
        canonicalJson({
          serverId: row.id,
          serverName: row.name,
          transport: row.transport,
          tools: tools.map((t) => ({
            registeredName: t.registeredName,
            inputSchemaDigest: t.inputSchemaDigest,
            requireApproval: t.requireApproval,
          })),
        }),
      );

      servers.push({
        serverId: row.id,
        serverName: row.name,
        transport: row.transport,
        tools,
        definitionDigest,
      });
    }

    const hash = computeSha256Hex(
      canonicalJson(
        servers.map((s) => ({ serverId: s.serverId, definitionDigest: s.definitionDigest })),
      ),
    );

    return Object.freeze({
      schemaVersion: 1,
      hash,
      servers,
      conflicts,
      missingServerIds,
    });
  }

  /**
   * Dispatches an MCP tool after verifying schema digest parity (retires connection on drift)
   * and enforcing L6 ApprovalLedger two-phase claim when `binding.requireApproval` is true (INV-L2-06).
   */
  async invokeTool(input: InvokeMcpToolInput): Promise<unknown> {
    const liveDigest = computeSha256Hex(canonicalJson(input.currentSchema));
    if (liveDigest !== input.binding.inputSchemaDigest) {
      input.onRetireConnection();
      throw new YiDotError(
        'VALIDATION_FAILED',
        `MCP tool schema drift detected for ${input.binding.registeredName}; connection retired`,
        409,
      );
    }

    if (!input.binding.requireApproval) {
      return input.execute(input.args);
    }

    if (input.approvalId === undefined || input.fenceEpoch === undefined) {
      throw new YiDotError(
        'FORBIDDEN',
        `MCP tool ${input.binding.registeredName} requires an approved L6 ApprovalLedger record`,
        403,
      );
    }

    const parametersDigest = computeSha256Hex(canonicalJson(input.args));
    const claim = this.approvals.claimDispatch({
      approvalId: input.approvalId,
      sessionId: input.sessionId,
      parametersDigest,
      fenceEpoch: input.fenceEpoch,
      dispatchOwner: `mcp:${input.binding.serverId}`,
    });
    if (claim === 'stale_fence') {
      throw new YiDotError('STALE_FENCE_EPOCH', 'Approval fence epoch is stale', 409);
    }
    if (claim !== 'claimed') {
      throw new YiDotError('APPROVAL_TRANSITION_INVALID', 'Approval is not ready for dispatch', 409);
    }

    try {
      const result = await input.execute(input.args);
      const serialized = canonicalJson(result);
      const resultDigest = computeSha256Hex(serialized);
      const resultCiphertext = this.vault.seal(
        {
          ownerUserId: input.ownerUserId,
          recordId: input.approvalId,
          purpose: 'approval.result',
        },
        result,
      );
      this.approvals.completeDispatch({
        approvalId: input.approvalId,
        resultCiphertext,
        resultDigest,
      });
      return result;
    } catch (error) {
      this.approvals.markUncertain({
        approvalId: input.approvalId,
        reason: error instanceof Error ? error.message : 'mcp_dispatch_error',
      });
      throw error;
    }
  }
}
