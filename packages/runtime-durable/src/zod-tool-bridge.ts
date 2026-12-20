import { z } from 'zod';
import type { Context as ChordContext, JsonValue } from '@earendil-works/chord';
import type { TSchema } from '@earendil-works/pi-ai';
import {
  defineTool,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import type {
  ApprovalId,
  FenceEpoch,
  SessionId,
  Sha256Hex,
} from '@yidot/protocol';
import { sha256Hex } from './input-ledger.js';
import type { ApprovalDispatchPort } from './types.js';

export interface ZodToolSpec<
  TSchemaIn extends z.ZodType,
  TDetails extends JsonValue = JsonValue,
> {
  readonly name: string;
  readonly description: string;
  readonly parameters: TSchemaIn;
  readonly replay?: 'safe' | 'unsafe';
  readonly executionMode?: 'parallel' | 'sequential';
  readonly callers?: readonly ('model' | 'tools')[];
  execute(
    args: z.infer<TSchemaIn>,
    api: ToolExecutionApi<TDetails>,
    context: ChordContext,
  ): Promise<ToolExecutionResult<TDetails>>;
}

export interface ApprovalDispatchContext {
  readonly approvalId: ApprovalId;
  readonly sessionId: SessionId;
  readonly fenceEpoch: FenceEpoch;
  readonly dispatchOwner: string;
}

export interface ApprovedToolEffectResult<TDetails extends JsonValue = JsonValue>
  extends ToolExecutionResult<TDetails> {
  readonly resultCiphertext: string;
  readonly resultDigest: Sha256Hex;
}

export interface ApprovalGatedZodToolSpec<
  TSchemaIn extends z.ZodType,
  TDetails extends JsonValue = JsonValue,
> {
  readonly name: string;
  readonly description: string;
  readonly parameters: TSchemaIn;
  readonly executionMode?: 'parallel' | 'sequential';
  readonly callers?: readonly ('model' | 'tools')[];
  readonly approvalPort: ApprovalDispatchPort;
  resolveApprovalContext(
    args: z.infer<TSchemaIn>,
    api: ToolExecutionApi<TDetails>,
  ): ApprovalDispatchContext | Promise<ApprovalDispatchContext>;
  executeApproved(
    args: z.infer<TSchemaIn>,
    api: ToolExecutionApi<TDetails>,
    context: ChordContext,
  ): Promise<ApprovedToolEffectResult<TDetails>>;
}

/**
 * Converts a Zod v4 schema into a plain Draft-07 JSON Schema object with `$schema` stripped.
 * Satisfies `@earendil-works/pi-ai` `TSchema` (`{}`) with zero `typebox` imports and zero `as` casts.
 */
export function zodToPiJsonSchema(schema: z.ZodType): TSchema {
  const raw: Record<string, unknown> = z.toJSONSchema(schema, {
    target: 'draft-07',
    io: 'input',
  });
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === '$schema') continue;
    cleaned[key] = value;
  }
  return cleaned;
}

/**
 * Registers a pure Zod-validated tool into `@earendil-works/pi-durable` without importing `typebox`.
 * Default replay policy is `'unsafe'` so interrupted executions never silently rerun.
 */
export function defineZodTool<
  TSchemaIn extends z.ZodType,
  TDetails extends JsonValue = JsonValue,
>(spec: ZodToolSpec<TSchemaIn, TDetails>): ToolRegistration<TSchema, TDetails> {
  const jsonParameters: TSchema = zodToPiJsonSchema(spec.parameters);

  return defineTool<TSchema, TDetails>({
    name: spec.name,
    description: spec.description,
    parameters: jsonParameters,
    replay: spec.replay ?? 'unsafe',
    ...(spec.executionMode !== undefined ? { executionMode: spec.executionMode } : {}),
    ...(spec.callers !== undefined ? { callers: spec.callers } : {}),
    execute: async (
      rawArgs: unknown,
      api: ToolExecutionApi<TDetails>,
      context: ChordContext,
    ) => {
      const parsed = spec.parameters.safeParse(rawArgs);
      if (!parsed.success) {
        return {
          isError: true,
          output: [{ type: 'text', text: `Invalid tool arguments: ${parsed.error.message}` }],
          diagnostics: [
            {
              severity: 'error',
              code: 'VALIDATION_FAILED',
              message: parsed.error.message,
            },
          ],
        };
      }
      return spec.execute(parsed.data, api, context);
    },
  });
}

/**
 * INV-L6-05 bridge between Pi Durable `ToolTask(replay: 'unsafe')` and L6 `ApprovalLedger`:
 * 1. Forces `replay: 'unsafe'` so crashed executions NEVER replay.
 * 2. Atomically claims `approved -> dispatching` BEFORE any external bytes leave the process.
 * 3. Any failure after claim transitions the approval to `uncertain` terminal state.
 */
export function defineApprovalGatedZodTool<
  TSchemaIn extends z.ZodType,
  TDetails extends JsonValue = JsonValue,
>(spec: ApprovalGatedZodToolSpec<TSchemaIn, TDetails>): ToolRegistration<TSchema, TDetails> {
  return defineZodTool<TSchemaIn, TDetails>({
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    replay: 'unsafe',
    ...(spec.executionMode !== undefined ? { executionMode: spec.executionMode } : {}),
    ...(spec.callers !== undefined ? { callers: spec.callers } : {}),
    execute: async (args, api, context) => {
      const parametersDigest = sha256Hex(JSON.stringify(args));
      const approvalCtx = await spec.resolveApprovalContext(args, api);
      const claimStatus = spec.approvalPort.claimDispatch({
        approvalId: approvalCtx.approvalId,
        sessionId: approvalCtx.sessionId,
        parametersDigest,
        fenceEpoch: approvalCtx.fenceEpoch,
        dispatchOwner: approvalCtx.dispatchOwner,
      });

      if (claimStatus !== 'claimed') {
        const code = claimStatus === 'stale_fence' ? 'STALE_FENCE_EPOCH' : 'EFFECT_NOT_SENT';
        return {
          isError: true,
          output: [
            {
              type: 'text',
              text: `Approval dispatch blocked (${code}) for approval ${approvalCtx.approvalId}`,
            },
          ],
          diagnostics: [{ severity: 'error', code, message: `Claim status: ${claimStatus}` }],
        };
      }

      try {
        const result = await spec.executeApproved(args, api, context);
        spec.approvalPort.completeDispatch({
          approvalId: approvalCtx.approvalId,
          resultCiphertext: result.resultCiphertext,
          resultDigest: result.resultDigest,
        });
        return {
          ...(result.output !== undefined ? { output: result.output } : {}),
          ...(result.structuredOutput !== undefined
            ? { structuredOutput: result.structuredOutput }
            : {}),
          ...(result.isError !== undefined ? { isError: result.isError } : {}),
          ...(result.details !== undefined ? { details: result.details } : {}),
          ...(result.diagnostics !== undefined ? { diagnostics: result.diagnostics } : {}),
          ...(result.usage !== undefined ? { usage: result.usage } : {}),
          ...(result.control !== undefined ? { control: result.control } : {}),
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        spec.approvalPort.markUncertain({
          approvalId: approvalCtx.approvalId,
          reason: message,
        });
        return {
          isError: true,
          output: [
            {
              type: 'text',
              text: `External effect entered uncertain terminal state: ${message}`,
            },
          ],
          diagnostics: [{ severity: 'error', code: 'EFFECT_UNCERTAIN', message }],
        };
      }
    },
  });
}
