import { z } from 'zod';
import { Sha256HexSchema } from './ids.js';

export const PromptBlockScopeSchema = z.enum(['main', 'subtask', 'both']);
export type PromptBlockScope = z.infer<typeof PromptBlockScopeSchema>;

export const PromptBlockOwnerSchema = z.enum([
  'platform',
  'dot',
  'workspace',
  'channel',
]);
export type PromptBlockOwner = z.infer<typeof PromptBlockOwnerSchema>;

export const PromptBlockSchema = z.object({
  id: z.string().min(1),
  version: z.number().int().positive(),
  scope: PromptBlockScopeSchema,
  owner: PromptBlockOwnerSchema,
  required: z.boolean(),
  condition: z.string().min(1),
  text: z.string(),
  hash: Sha256HexSchema,
  bytes: z.number().int().nonnegative(),
  estimatedTokens: z.number().int().nonnegative(),
});
export type PromptBlock = z.infer<typeof PromptBlockSchema>;

export const PromptPlanSchema = z.object({
  version: z.literal(1),
  blocks: z.array(PromptBlockSchema),
  text: z.string(),
  hash: Sha256HexSchema,
  totalBytes: z.number().int().nonnegative(),
  estimatedTokens: z.number().int().nonnegative(),
  warnings: z.array(z.string()),
  errors: z.array(z.string()),
});
export type PromptPlan = z.infer<typeof PromptPlanSchema>;

export const ContextBudgetStatusSchema = z.enum([
  'unavailable',
  'ok',
  'warning',
  'hard_exceeded',
]);
export type ContextBudgetStatus = z.infer<typeof ContextBudgetStatusSchema>;

export const ContextBudgetAssessmentSchema = z.object({
  status: ContextBudgetStatusSchema,
  startupTokens: z.number().int().nonnegative().optional(),
  totalTokens: z.number().int().nonnegative().optional(),
  maxTokens: z.number().int().positive().optional(),
  warningThreshold: z.number().int().nonnegative().optional(),
  hardThreshold: z.number().int().nonnegative().optional(),
  warning: z.string().optional(),
  error: z.string().optional(),
});
export type ContextBudgetAssessment = z.infer<typeof ContextBudgetAssessmentSchema>;
