import crypto from 'node:crypto';
import { toUtcIsoTimestamp } from '@yidot/protocol';
import { z } from 'zod';
import type { DatabaseContext } from '../db/index.js';
import {
  UsageRecordInputSchema,
  UsageRecordRowSchema,
  type UsageRecord,
  type UsageRecordInput,
  type UsageSummary,
  type UsageSummaryFilter,
} from './types.js';

const SummaryRowSchema = z.object({
  total_runs: z.number().int().nonnegative(),
  priced_runs: z.number().int().nonnegative(),
  unpriced_runs: z.number().int().nonnegative(),
  input_tokens: z.number().int().nonnegative(),
  output_tokens: z.number().int().nonnegative(),
  cache_read_tokens: z.number().int().nonnegative(),
  verified_cost_usd: z.number().finite().nonnegative(),
});

/**
 * Honest monotonic usage ledger (INV-L7-05):
 * - Unknown cost is stored as pricing_status='unpriced', cost_usd=NULL (never $0).
 * - Repeated upserts for the same run_id take MAX token counts and never downgrade
 *   a previously verified 'priced' row back to 'unpriced'.
 */
export class UsageStore {
  private readonly db: DatabaseContext;
  private readonly now: () => Date;

  constructor(db: DatabaseContext, now: () => Date = () => new Date()) {
    this.db = db;
    this.now = now;
  }

  recordRunUsage(input: UsageRecordInput): UsageRecord {
    const parsed = UsageRecordInputSchema.parse(input);
    const id = `use_${crypto.randomUUID()}`;
    const createdAt = toUtcIsoTimestamp(this.now());
    const pricingStatus = parsed.verifiedCostUsd === null ? 'unpriced' : 'priced';
    const costUsd = parsed.verifiedCostUsd;

    const raw = this.db.transaction(() => {
      this.db
        .prepareCached(
          `INSERT INTO usage_records(
             id, run_id, user_id, workspace_id, session_id, provider_id, model_id,
             input_tokens, output_tokens, cache_read_tokens, pricing_status, cost_usd, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(run_id) DO UPDATE SET
             input_tokens = MAX(usage_records.input_tokens, excluded.input_tokens),
             output_tokens = MAX(usage_records.output_tokens, excluded.output_tokens),
             cache_read_tokens = MAX(usage_records.cache_read_tokens, excluded.cache_read_tokens),
             pricing_status = CASE
               WHEN usage_records.pricing_status = 'priced' OR excluded.pricing_status = 'priced'
               THEN 'priced'
               ELSE 'unpriced'
             END,
             cost_usd = CASE
               WHEN usage_records.pricing_status = 'priced' AND excluded.pricing_status = 'priced'
                 THEN MAX(COALESCE(usage_records.cost_usd, 0), COALESCE(excluded.cost_usd, 0))
               WHEN usage_records.pricing_status = 'priced'
                 THEN usage_records.cost_usd
               ELSE excluded.cost_usd
             END`,
        )
        .run(
          id,
          parsed.runId,
          parsed.userId,
          parsed.workspaceId,
          parsed.sessionId,
          parsed.providerId,
          parsed.modelId,
          parsed.inputTokens,
          parsed.outputTokens,
          parsed.cacheReadTokens,
          pricingStatus,
          costUsd,
          createdAt,
        );

      return this.db
        .prepareCached(
          `SELECT id, run_id, user_id, workspace_id, session_id, provider_id, model_id,
                  input_tokens, output_tokens, cache_read_tokens, pricing_status, cost_usd, created_at
           FROM usage_records WHERE run_id = ?`,
        )
        .get(parsed.runId);
    }, 'immediate');

    const row = UsageRecordRowSchema.parse(raw);
    return Object.freeze({
      id: row.id,
      runId: row.run_id,
      userId: row.user_id,
      workspaceId: row.workspace_id,
      sessionId: row.session_id,
      providerId: row.provider_id,
      modelId: row.model_id,
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      cacheReadTokens: row.cache_read_tokens,
      pricingStatus: row.pricing_status,
      costUsd: row.cost_usd,
      createdAt: row.created_at,
    });
  }

  summarize(filter: UsageSummaryFilter = {}): UsageSummary {
    const clauses: string[] = [];
    const params: string[] = [];

    if (filter.userId !== undefined) {
      clauses.push('user_id = ?');
      params.push(filter.userId);
    }
    if (filter.workspaceId !== undefined) {
      clauses.push('workspace_id = ?');
      params.push(filter.workspaceId);
    }
    if (filter.sessionId !== undefined) {
      clauses.push('session_id = ?');
      params.push(filter.sessionId);
    }
    if (filter.since !== undefined) {
      clauses.push('created_at >= ?');
      params.push(filter.since);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const raw = this.db
      .prepareCached(
        `SELECT
           COUNT(*) AS total_runs,
           COALESCE(SUM(CASE WHEN pricing_status = 'priced' THEN 1 ELSE 0 END), 0) AS priced_runs,
           COALESCE(SUM(CASE WHEN pricing_status = 'unpriced' THEN 1 ELSE 0 END), 0) AS unpriced_runs,
           COALESCE(SUM(input_tokens), 0) AS input_tokens,
           COALESCE(SUM(output_tokens), 0) AS output_tokens,
           COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
           COALESCE(SUM(CASE WHEN pricing_status = 'priced' THEN COALESCE(cost_usd, 0) ELSE 0 END), 0) AS verified_cost_usd
         FROM usage_records
         ${whereSql}`,
      )
      .get(...params);

    const row = SummaryRowSchema.parse(raw);
    return Object.freeze({
      totalRuns: row.total_runs,
      pricedRuns: row.priced_runs,
      unpricedRuns: row.unpriced_runs,
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      cacheReadTokens: row.cache_read_tokens,
      verifiedCostUsd: row.verified_cost_usd,
    });
  }
}
