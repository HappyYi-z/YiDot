import {
  YiDotError,
  type ContextBudgetAssessment,
  type PromptBlock,
  type PromptPlan,
  type Sha256Hex,
} from '@yidot/protocol';
import { canonicalJson, computeSha256Hex } from '../security/index.js';
import type {
  ConfigFingerprintInput,
  ContextBudgetInput,
  PromptPlanInput,
} from './types.js';

export const PROMPT_WARNING_TOKENS = 50_000;
export const PROMPT_HARD_TOKENS = 100_000;

export function estimateTokens(text: string): number {
  const bytes = Buffer.byteLength(text, 'utf8');
  return bytes === 0 ? 0 : Math.ceil(bytes / 4);
}

/**
 * Pure deterministic PromptPlan compiler (INV-L3-01, INV-L3-02).
 * Rejects duplicate block IDs and empty required blocks.
 * Subtask scope strictly excludes `scope: 'main'` blocks.
 */
export function buildPromptPlan(input: PromptPlanInput): PromptPlan {
  const seenIds = new Set<string>();
  const compiledBlocks: PromptBlock[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];

  for (const draft of input.blocks) {
    if (seenIds.has(draft.id)) {
      throw new YiDotError(
        'VALIDATION_FAILED',
        `Duplicate prompt block id: ${draft.id}`,
        400,
      );
    }
    seenIds.add(draft.id);

    const included =
      draft.scope === 'both' || draft.scope === input.targetScope;
    if (!included) continue;

    if (draft.required && draft.text.trim().length === 0) {
      throw new YiDotError(
        'VALIDATION_FAILED',
        `Required prompt block '${draft.id}' is empty`,
        400,
      );
    }

    const bytes = Buffer.byteLength(draft.text, 'utf8');
    const estimatedTokens = estimateTokens(draft.text);
    const hash = computeSha256Hex(draft.text);
    compiledBlocks.push({
      id: draft.id,
      version: draft.version,
      scope: draft.scope,
      owner: draft.owner,
      required: draft.required,
      condition: draft.condition,
      text: draft.text,
      hash,
      bytes,
      estimatedTokens,
    });
  }

  const text = compiledBlocks.map((b) => b.text).join('\n\n');
  const totalBytes = Buffer.byteLength(text, 'utf8');
  const totalEstimatedTokens = compiledBlocks.reduce((acc, b) => acc + b.estimatedTokens, 0);

  if (totalEstimatedTokens >= PROMPT_HARD_TOKENS) {
    errors.push(
      `Prompt estimated tokens (${totalEstimatedTokens}) exceed hard limit (${PROMPT_HARD_TOKENS})`,
    );
  } else if (totalEstimatedTokens >= PROMPT_WARNING_TOKENS) {
    warnings.push(
      `Prompt estimated tokens (${totalEstimatedTokens}) exceed warning threshold (${PROMPT_WARNING_TOKENS})`,
    );
  }

  const planHash = computeSha256Hex(
    canonicalJson({
      targetScope: input.targetScope,
      blocks: compiledBlocks.map((b) => ({ id: b.id, version: b.version, hash: b.hash })),
    }),
  );

  return Object.freeze({
    version: 1 as const,
    blocks: compiledBlocks,
    text,
    hash: planHash,
    totalBytes,
    estimatedTokens: totalEstimatedTokens,
    warnings,
    errors,
  });
}

/**
 * 4-state model-window-aware context budget assessment:
 *   warningThreshold = min(50_000, floor(0.25 * maxTokens))
 *   hardThreshold    = min(100_000, floor(0.40 * maxTokens))
 */
export function assessContextBudget(input: ContextBudgetInput): ContextBudgetAssessment {
  if (input.maxTokens === undefined || input.maxTokens <= 0 || input.startupTokens === undefined) {
    return Object.freeze({
      status: 'unavailable' as const,
      ...(input.startupTokens !== undefined ? { startupTokens: input.startupTokens } : {}),
      ...(input.totalTokens !== undefined ? { totalTokens: input.totalTokens } : {}),
      ...(input.maxTokens !== undefined && input.maxTokens > 0 ? { maxTokens: input.maxTokens } : {}),
    });
  }

  const warningThreshold = Math.min(PROMPT_WARNING_TOKENS, Math.floor(0.25 * input.maxTokens));
  const hardThreshold = Math.min(PROMPT_HARD_TOKENS, Math.floor(0.4 * input.maxTokens));

  if (input.startupTokens >= hardThreshold) {
    return Object.freeze({
      status: 'hard_exceeded' as const,
      startupTokens: input.startupTokens,
      ...(input.totalTokens !== undefined ? { totalTokens: input.totalTokens } : {}),
      maxTokens: input.maxTokens,
      warningThreshold,
      hardThreshold,
      error: `Startup tokens (${input.startupTokens}) exceed hard threshold (${hardThreshold})`,
    });
  }

  if (input.startupTokens >= warningThreshold) {
    return Object.freeze({
      status: 'warning' as const,
      startupTokens: input.startupTokens,
      ...(input.totalTokens !== undefined ? { totalTokens: input.totalTokens } : {}),
      maxTokens: input.maxTokens,
      warningThreshold,
      hardThreshold,
      warning: `Startup tokens (${input.startupTokens}) exceed warning threshold (${warningThreshold})`,
    });
  }

  return Object.freeze({
    status: 'ok' as const,
    startupTokens: input.startupTokens,
    ...(input.totalTokens !== undefined ? { totalTokens: input.totalTokens } : {}),
    maxTokens: input.maxTokens,
    warningThreshold,
    hardThreshold,
  });
}

export function computeConfigFingerprint(input: ConfigFingerprintInput): Sha256Hex {
  return computeSha256Hex(
    canonicalJson({
      dotIdentityHash: input.dotIdentityHash,
      providerId: input.providerId,
      modelId: input.modelId,
      skillManifestHash: input.skillManifestHash,
      mcpManifestHash: input.mcpManifestHash,
      executionMode: input.executionMode,
      autoCompactEnabled: input.autoCompactEnabled,
    }),
  );
}
