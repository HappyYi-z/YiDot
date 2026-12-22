import crypto from 'node:crypto';
import {
  parseSealedEnvelope,
  type AuthPrincipal,
  type DatabaseContext,
  type SecretsVault,
  type StructuredLogger,
} from '@yidot/core';
import {
  ProviderApiKindSchema,
  ProviderIdSchema,
  YiDotError,
  parseProviderId,
  toUtcIsoTimestamp,
  type ProviderApiKind,
  type ProviderId,
} from '@yidot/protocol';
import type { ProviderInvokeResult } from '@yidot/runtime-durable';
import { z } from 'zod';
import type { HostModelProxyInvokeInput } from '../orchestration/host-model-proxy.js';
import {
  buildAnthropicRequestBody,
  buildOpenAiRequestBody,
  parseAnthropicResponse,
  parseOpenAiResponse,
  type ParsedProviderResponse,
} from './provider-codec.js';

export const CreateProviderInputSchema = z.object({
  name: z.string().trim().min(1).max(64),
  apiKind: ProviderApiKindSchema,
  baseUrl: z.string().url(),
  defaultModel: z.string().trim().min(1).max(128),
  apiKey: z.string().min(1).max(512),
  priority: z.number().int().min(0).max(1_000).default(0),
  enabled: z.boolean().default(true),
  isDefault: z.boolean().default(false),
});
export type CreateProviderInput = z.input<typeof CreateProviderInputSchema>;

const ProviderPublicRowSchema = z.object({
  id: ProviderIdSchema,
  name: z.string(),
  api_kind: ProviderApiKindSchema,
  base_url: z.string(),
  default_model: z.string(),
  priority: z.number().int(),
  enabled: z.number().int(),
  is_default: z.number().int(),
});

const ProviderInvokeRowSchema = ProviderPublicRowSchema.extend({
  api_key_ciphertext: z.string().min(1),
});

const ApiKeyStringSchema = z.string().min(1);

export interface ProviderPublicRecord {
  readonly providerId: ProviderId;
  readonly name: string;
  readonly apiKind: ProviderApiKind;
  readonly baseUrl: string;
  readonly defaultModel: string;
  readonly priority: number;
  readonly enabled: boolean;
  readonly isDefault: boolean;
}

export interface ProviderRegistryOptions {
  readonly db: DatabaseContext;
  readonly vault: SecretsVault;
  readonly allowInsecureLoopback?: boolean;
  readonly logger?: StructuredLogger;
  readonly now?: () => Date;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1' || lower === '[::1]';
}

function isBlockedMetadataHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === '169.254.169.254' || lower === 'metadata.google.internal';
}

function validateProviderBaseUrl(rawUrl: string, allowInsecureLoopback: boolean): string {
  const parsed = new URL(rawUrl);
  if (isBlockedMetadataHost(parsed.hostname)) {
    throw new YiDotError('VALIDATION_FAILED', 'Provider metadata endpoint is forbidden', 400);
  }
  if (parsed.protocol === 'https:') {
    return parsed.toString().replace(/\/+$/, '');
  }
  if (parsed.protocol === 'http:' && allowInsecureLoopback && isLoopbackHost(parsed.hostname)) {
    return parsed.toString().replace(/\/+$/, '');
  }
  throw new YiDotError(
    'VALIDATION_FAILED',
    'Provider baseUrl must use HTTPS (or explicitly allowed loopback HTTP)',
    400,
  );
}

function redactSecret(text: string, secret: string): string {
  const sanitized = secret.length > 0 ? text.replaceAll(secret, '[REDACTED]') : text;
  return sanitized.slice(0, 256);
}

function toPublicRecord(row: z.infer<typeof ProviderPublicRowSchema>): ProviderPublicRecord {
  return Object.freeze({
    providerId: row.id,
    name: row.name,
    apiKind: row.api_kind,
    baseUrl: row.base_url,
    defaultModel: row.default_model,
    priority: row.priority,
    enabled: row.enabled === 1,
    isDefault: row.is_default === 1,
  });
}

function assertActiveAdmin(actor: AuthPrincipal): void {
  if (actor.role !== 'admin' || actor.status !== 'active') {
    throw new YiDotError('FORBIDDEN', 'Active admin privileges required for provider management', 403);
  }
}

/**
 * Provider configuration registry and native HTTP client (zero retries, INV-L4-04):
 * - Seals API keys with SecretsVault ('provider.api_key' AAD).
 * - Unseals API keys strictly inside invoke() local scope and redacts echoes from errors.
 * - Reports honest reportedCostUsd: null ('unpriced', INV-L7-05) until verified billing exists.
 */
export class ProviderRegistry {
  private readonly db: DatabaseContext;
  private readonly vault: SecretsVault;
  private readonly allowInsecureLoopback: boolean;
  private readonly logger: StructuredLogger | undefined;
  private readonly now: () => Date;

  constructor(options: ProviderRegistryOptions) {
    this.db = options.db;
    this.vault = options.vault;
    this.allowInsecureLoopback = options.allowInsecureLoopback ?? false;
    this.logger = options.logger;
    this.now = options.now ?? (() => new Date());
  }

  createProvider(actor: AuthPrincipal, rawInput: CreateProviderInput): ProviderPublicRecord {
    assertActiveAdmin(actor);
    const input = CreateProviderInputSchema.parse(rawInput);
    const normalizedBaseUrl = validateProviderBaseUrl(input.baseUrl, this.allowInsecureLoopback);
    const providerId = parseProviderId(`prov_${crypto.randomUUID()}`);
    const nowIso = toUtcIsoTimestamp(this.now());
    const ciphertext = this.vault.seal(
      { ownerUserId: 'system', recordId: providerId, purpose: 'provider.api_key' },
      input.apiKey,
    );

    this.db.transaction(() => {
      if (input.isDefault) {
        this.db
          .prepareCached('UPDATE providers SET is_default = 0, updated_at = ? WHERE is_default = 1')
          .run(nowIso);
      }
      this.db
        .prepareCached(
          `INSERT INTO providers(
             id, name, api_kind, base_url, default_model, api_key_ciphertext,
             priority, enabled, is_default, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          providerId,
          input.name,
          input.apiKind,
          normalizedBaseUrl,
          input.defaultModel,
          ciphertext,
          input.priority,
          input.enabled ? 1 : 0,
          input.isDefault ? 1 : 0,
          nowIso,
          nowIso,
        );
    }, 'immediate');

    return this.requirePublic(providerId);
  }

  listProviders(actor: AuthPrincipal): readonly ProviderPublicRecord[] {
    assertActiveAdmin(actor);
    const rows = this.db
      .prepareCached(
        `SELECT id, name, api_kind, base_url, default_model, priority, enabled, is_default
         FROM providers ORDER BY is_default DESC, priority DESC, created_at ASC`,
      )
      .all();
    return rows.map((raw) => toPublicRecord(ProviderPublicRowSchema.parse(raw)));
  }

  getDefaultProviderId(): ProviderId | null {
    const raw: unknown = this.db
      .prepareCached(
        `SELECT id FROM providers WHERE enabled = 1 ORDER BY is_default DESC, priority DESC, created_at ASC LIMIT 1`,
      )
      .get();
    if (raw === undefined) return null;
    return z.object({ id: ProviderIdSchema }).parse(raw).id;
  }

  getProviderMeta(providerId: ProviderId): Pick<ProviderPublicRecord, 'providerId' | 'apiKind' | 'defaultModel' | 'enabled'> {
    const rec = this.requirePublic(providerId);
    return { providerId: rec.providerId, apiKind: rec.apiKind, defaultModel: rec.defaultModel, enabled: rec.enabled };
  }

  async invoke(input: HostModelProxyInvokeInput): Promise<ProviderInvokeResult> {
    const startedAt = Date.now();
    const raw: unknown = this.db
      .prepareCached(
        `SELECT id, name, api_kind, base_url, default_model, api_key_ciphertext, priority, enabled, is_default
         FROM providers WHERE id = ?`,
      )
      .get(input.providerId);
    if (raw === undefined) {
      throw new YiDotError('NOT_FOUND', 'Configured provider not found', 404);
    }
    const row = ProviderInvokeRowSchema.parse(raw);
    if (row.enabled !== 1) {
      throw new YiDotError('VALIDATION_FAILED', 'Configured provider is disabled', 400);
    }

    const envelope = parseSealedEnvelope(row.api_key_ciphertext);
    const apiKey = this.vault.open(
      { ownerUserId: 'system', recordId: row.id, purpose: 'provider.api_key' },
      envelope,
      ApiKeyStringSchema,
    );
    const modelId = input.modelId.length > 0 ? input.modelId : row.default_model;

    try {
      const parsed = await this.dispatchHttp(row.api_kind, row.base_url, apiKey, modelId, input);
      const toolCalls = parsed.completion.kind === 'tool_use' ? parsed.completion.toolCalls : [];
      this.logger?.info('provider.invoke', {
        sessionId: input.sessionId,
        runId: input.runId,
        providerId: row.id,
        apiKind: row.api_kind,
        modelId,
        status: 'ok',
        stopReason: parsed.completion.stopReason,
        toolCallCount: toolCalls.length,
        inputTokens: parsed.inputTokens,
        outputTokens: parsed.outputTokens,
        durationMs: Math.max(0, Date.now() - startedAt),
      });
      return {
        text: parsed.completion.text,
        toolCalls,
        stopReason: parsed.completion.stopReason,
        inputTokens: parsed.inputTokens,
        outputTokens: parsed.outputTokens,
        cacheReadTokens: parsed.cacheReadTokens,
        reportedCostUsd: null,
      };
    } catch (error) {
      const mapped = this.mapInvokeError(error, apiKey, input.signal);
      this.logger?.warn('provider.invoke', {
        sessionId: input.sessionId,
        runId: input.runId,
        providerId: row.id,
        apiKind: row.api_kind,
        modelId,
        status: mapped.code,
        durationMs: Math.max(0, Date.now() - startedAt),
      });
      throw mapped;
    }
  }

  private mapInvokeError(error: unknown, apiKey: string, signal: AbortSignal): YiDotError {
    if (error instanceof YiDotError) return error;
    if (signal.aborted) {
      return new YiDotError('TURN_ABORTED', 'Provider request aborted', 409);
    }
    const rawMsg = error instanceof Error ? error.message : 'Provider request failed';
    return new YiDotError('PROVIDER_ERROR', redactSecret(rawMsg, apiKey), 502);
  }

  private async dispatchHttp(
    apiKind: ProviderApiKind,
    baseUrl: string,
    apiKey: string,
    modelId: string,
    input: HostModelProxyInvokeInput,
  ): Promise<ParsedProviderResponse> {
    const isAnthropic = apiKind === 'anthropic-messages';
    const endpoint = isAnthropic ? `${baseUrl}/v1/messages` : `${baseUrl}/v1/chat/completions`;
    const headers: Record<string, string> = isAnthropic
      ? { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
      : { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` };
    const body = isAnthropic
      ? buildAnthropicRequestBody(modelId, input)
      : buildOpenAiRequestBody(modelId, input);

    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: input.signal,
    });
    if (!response.ok) {
      const errText = redactSecret(await response.text(), apiKey);
      throw new YiDotError('PROVIDER_ERROR', `${apiKind} upstream error (HTTP ${response.status}): ${errText}`, 502);
    }
    let rawJson: unknown;
    try {
      rawJson = await response.json();
    } catch {
      throw new YiDotError('PROVIDER_ERROR', `${apiKind} returned invalid JSON`, 502);
    }
    return isAnthropic ? parseAnthropicResponse(rawJson) : parseOpenAiResponse(rawJson);
  }

  private requirePublic(providerId: ProviderId): ProviderPublicRecord {
    const raw: unknown = this.db
      .prepareCached(
        `SELECT id, name, api_kind, base_url, default_model, priority, enabled, is_default
         FROM providers WHERE id = ?`,
      )
      .get(providerId);
    if (raw === undefined) throw new YiDotError('NOT_FOUND', 'Provider not found', 404);
    return toPublicRecord(ProviderPublicRowSchema.parse(raw));
  }
}
