import type {
  AuthPrincipal,
  DatabaseContext,
  MemoryService,
  SecurityKernel,
  StructuredLogger,
} from '@yidot/core';
import {
  PermissionSchema,
  SessionIdSchema,
  UserIdSchema,
  UserRoleSchema,
  UserStatusSchema,
  WorkspaceIdSchema,
  YiDotError,
  type ModelToolResultOutcome,
  type SessionId,
  type ToolDefinition,
  type TurnId,
  type WorkspaceId,
} from '@yidot/protocol';
import type { DurableHostToolSpec } from '@yidot/runtime-durable';
import { z } from 'zod';

const MemorySearchArgsSchema = z.object({
  query: z.string().min(1).max(512),
  limit: z.number().int().min(1).max(50).optional(),
});

const LiveSessionOwnerSchema = z.object({
  workspace_id: WorkspaceIdSchema,
  owner_user_id: UserIdSchema,
  role: UserRoleSchema,
  status: UserStatusSchema,
  permissions_json: z.string(),
});

function toCleanJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const raw: Record<string, unknown> = z.toJSONSchema(schema, { target: 'draft-07', io: 'input' });
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k === '$schema') continue;
    cleaned[k] = v;
  }
  return cleaned;
}

interface HostToolEntry {
  readonly definition: ToolDefinition;
  readonly schema: z.ZodType;
  readonly replay: 'safe' | 'unsafe';
  readonly run: (
    ctx: { readonly actor: AuthPrincipal; readonly workspaceId: WorkspaceId; readonly memory: MemoryService },
    parsedArgs: unknown,
  ) => unknown;
}

const HOST_TOOL_CATALOG: ReadonlyMap<string, HostToolEntry> = new Map([
  [
    'memory.search',
    {
      definition: {
        name: 'memory.search',
        description: 'Search persisted workspace memory items matching a query.',
        inputSchema: toCleanJsonSchema(MemorySearchArgsSchema),
      },
      schema: MemorySearchArgsSchema,
      replay: 'safe',
      run: (ctx, parsedArgs) => {
        const args = MemorySearchArgsSchema.parse(parsedArgs);
        return ctx.memory.search(ctx.actor, ctx.workspaceId, args.query, args.limit);
      },
    },
  ],
]);

export const DEFAULT_ALLOWED_TOOL_NAMES: readonly string[] = Object.freeze(['memory.search']);

export interface HostToolBrokerOptions {
  readonly db: DatabaseContext;
  readonly security: SecurityKernel;
  readonly memory: MemoryService;
  readonly logger?: StructuredLogger;
}

export interface ExecuteToolInput {
  readonly actor: AuthPrincipal;
  readonly sessionId: SessionId;
  readonly workspaceId: WorkspaceId;
  readonly allowedToolNames: readonly string[];
  readonly toolName: string;
  readonly rawArgs: Record<string, unknown>;
  readonly turnId?: TurnId;
  readonly requestId?: string;
}

/**
 * Single authoritative host tool registry & authorization boundary for BOTH
 * `runner-coding` broker RPCs and `runtime-durable` registered tools.
 * Model-supplied tool names can never widen `allowedToolNames`.
 */
export class HostToolBroker {
  private readonly db: DatabaseContext;
  private readonly security: SecurityKernel;
  private readonly memory: MemoryService;
  private readonly logger: StructuredLogger | undefined;

  constructor(options: HostToolBrokerOptions) {
    this.db = options.db;
    this.security = options.security;
    this.memory = options.memory;
    this.logger = options.logger;
  }

  resolveAllowedToolDefinitions(allowedNames: readonly string[]): readonly ToolDefinition[] {
    const allowedSet = new Set(allowedNames);
    const out: ToolDefinition[] = [];
    for (const [name, entry] of HOST_TOOL_CATALOG.entries()) {
      if (allowedSet.has(name)) out.push(entry.definition);
    }
    return out;
  }

  executeToolCall(input: ExecuteToolInput): ModelToolResultOutcome {
    const startedAt = Date.now();
    let outcome: ModelToolResultOutcome;
    try {
      this.security.authorizeResource(input.actor, { kind: 'session', id: input.sessionId }, 'modify');
      const entry = HOST_TOOL_CATALOG.get(input.toolName);
      if (entry === undefined) {
        outcome = { kind: 'unknown_tool', message: `Unknown tool: ${input.toolName}` };
      } else if (!input.allowedToolNames.includes(input.toolName)) {
        outcome = {
          kind: 'denied',
          code: 'TOOL_NOT_ALLOWED',
          message: `Tool '${input.toolName}' is not permitted for this session`,
        };
      } else {
        const parsed = entry.schema.safeParse(input.rawArgs);
        if (!parsed.success) {
          outcome = { kind: 'error', code: 'VALIDATION_FAILED', message: parsed.error.message };
        } else {
          outcome = {
            kind: 'ok',
            output: entry.run({ actor: input.actor, workspaceId: input.workspaceId, memory: this.memory }, parsed.data),
          };
        }
      }
    } catch (error) {
      const code = error instanceof YiDotError ? error.code : 'TOOL_EXECUTION_FAILED';
      const message = error instanceof Error ? error.message : 'Tool execution failed';
      outcome = { kind: 'error', code, message };
    }

    this.logger?.info('tool.execute', {
      sessionId: input.sessionId,
      ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
      ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
      toolName: input.toolName,
      status: outcome.kind,
      durationMs: Math.max(0, Date.now() - startedAt),
    });
    return outcome;
  }

  createDurableToolSpecs(
    sessionId: SessionId,
    allowedToolNames: readonly string[] = DEFAULT_ALLOWED_TOOL_NAMES,
  ): readonly DurableHostToolSpec[] {
    const allowedSet = new Set(allowedToolNames);
    const specs: DurableHostToolSpec[] = [];
    for (const [name, entry] of HOST_TOOL_CATALOG.entries()) {
      if (!allowedSet.has(name)) continue;
      specs.push({
        name: entry.definition.name,
        description: entry.definition.description,
        parameters: entry.schema,
        replay: entry.replay,
        execute: (args, ctx) => {
          const parsedId = SessionIdSchema.parse(ctx.sessionId);
          const rawRow: unknown = this.db
            .prepareCached(
              `SELECT s.workspace_id, s.owner_user_id, u.role, u.status, u.permissions_json
               FROM sessions s JOIN users u ON u.id = s.owner_user_id WHERE s.id = ?`,
            )
            .get(parsedId);
          if (rawRow === undefined) {
            return Promise.resolve({ output: JSON.stringify({ error: 'NOT_FOUND', message: 'Session not found' }), isError: true });
          }
          const row = LiveSessionOwnerSchema.parse(rawRow);
          if (row.status !== 'active') {
            return Promise.resolve({ output: JSON.stringify({ error: 'UNAUTHORIZED', message: 'Session owner is inactive' }), isError: true });
          }
          const actor: AuthPrincipal = Object.freeze({
            userId: row.owner_user_id,
            role: row.role,
            status: row.status,
            permissions: new Set(z.array(PermissionSchema).parse(JSON.parse(row.permissions_json))),
            authSessionId: `durable:${parsedId}`,
            surface: 'tool_ipc',
          });
          const rawArgs = typeof args === 'object' && args !== null && !Array.isArray(args)
            ? Object.fromEntries(Object.entries(args))
            : {};
          const outcome = this.executeToolCall({
            actor,
            sessionId: parsedId,
            workspaceId: row.workspace_id,
            allowedToolNames,
            toolName: name,
            rawArgs,
          });
          switch (outcome.kind) {
            case 'ok':
              return Promise.resolve({ output: JSON.stringify(outcome.output ?? null), isError: false });
            case 'denied':
              return Promise.resolve({ output: JSON.stringify({ error: outcome.code, message: outcome.message }), isError: true });
            case 'unknown_tool':
              return Promise.resolve({ output: JSON.stringify({ error: 'UNKNOWN_TOOL', message: outcome.message }), isError: true });
            case 'error':
              return Promise.resolve({ output: JSON.stringify({ error: outcome.code, message: outcome.message }), isError: true });
          }
        },
      });
    }
    return specs;
  }
}
