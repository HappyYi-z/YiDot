import crypto from 'node:crypto';
import http from 'node:http';
import type { SecurityKernel } from '@yidot/core';
import {
  ModelPriorMessageSchema,
  ModelToolExchangeSchema,
  ToolDefinitionSchema,
  YiDotError,
  type ModelPriorMessage,
  type ModelToolExchange,
  type ProviderId,
  type RunId,
  type SessionId,
  type ToolDefinition,
  type UserId,
} from '@yidot/protocol';
import type { MeteredModelTransport, ProviderInvokeResult } from '@yidot/runtime-durable';
import { z } from 'zod';

const ProxyRequestSchema = z.object({
  runId: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
  modelId: z.string().min(1).optional(),
  prompt: z.string(),
  systemPrompt: z.string().optional(),
  toolNames: z.array(z.string()).optional(),
  tools: z.array(ToolDefinitionSchema).default([]),
  exchanges: z.array(ModelToolExchangeSchema).default([]),
  priorMessages: z.array(ModelPriorMessageSchema).default([]),
  toolResults: z.array(z.unknown()).optional(),
});

interface RegisteredRun {
  readonly tokenBuffer: Buffer;
  readonly sessionId: SessionId;
  readonly runId: RunId;
  readonly ownerUserId: UserId;
  readonly providerId: ProviderId;
  readonly modelId: string;
  readonly controller: AbortController;
  readonly cleanupSignal: () => void;
  readonly authorizeDispatch: () => void | Promise<void>;
}

export interface HostModelProxyInvokeInput {
  readonly sessionId: SessionId;
  readonly runId: RunId;
  readonly ownerUserId: UserId;
  readonly providerId: ProviderId;
  readonly modelId: string;
  readonly prompt: string;
  readonly systemPrompt: string;
  readonly tools?: readonly ToolDefinition[];
  readonly exchanges?: readonly ModelToolExchange[];
  readonly priorMessages?: readonly ModelPriorMessage[];
  readonly signal: AbortSignal;
}

export interface HostModelProxyOptions {
  readonly transport: MeteredModelTransport;
  readonly security?: SecurityKernel;
  readonly invokeProvider: (input: HostModelProxyInvokeInput) => Promise<ProviderInvokeResult>;
}

/**
 * Localhost per-Run ephemeral model egress proxy (INV-L4-03, INV-L4-04):
 * - Issues random 256-bit ephemeral token per run and revokes it in finally.
 * - Verifies Bearer token using crypto.timingSafeEqual.
 * - Delegates all invocations through L5 MeteredModelTransport with live L6 owner check.
 */
export class HostModelProxy {
  private readonly transport: MeteredModelTransport;
  private readonly security: SecurityKernel | undefined;
  private readonly invokeProvider: HostModelProxyOptions['invokeProvider'];
  private readonly runsByTokenHash = new Map<string, RegisteredRun>();
  private readonly tokenHashByRunId = new Map<RunId, string>();
  private server: http.Server | null = null;
  private port = 0;

  constructor(options: HostModelProxyOptions) {
    this.transport = options.transport;
    this.security = options.security;
    this.invokeProvider = options.invokeProvider;
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<void> {
    if (this.server !== null) return;
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (addr === null || typeof addr === 'string') {
      throw new YiDotError('INTERNAL_ERROR', 'Failed to bind HostModelProxy', 500);
    }
    this.port = addr.port;
  }

  registerRun(input: {
    readonly sessionId: SessionId;
    readonly runId: RunId;
    readonly ownerUserId: UserId;
    readonly providerId: ProviderId;
    readonly modelId: string;
    readonly signal?: AbortSignal;
    readonly authorizeDispatch?: () => void | Promise<void>;
  }): { readonly baseUrl: string; readonly ephemeralToken: string } {
    const ephemeralToken = crypto.randomBytes(32).toString('hex');
    const tokenBuffer = Buffer.from(ephemeralToken, 'utf8');
    const hash = crypto.createHash('sha256').update(tokenBuffer).digest('hex');
    const controller = new AbortController();
    const onParentAbort = (): void => controller.abort(input.signal?.reason);
    if (input.signal !== undefined) {
      if (input.signal.aborted) controller.abort(input.signal.reason);
      else input.signal.addEventListener('abort', onParentAbort, { once: true });
    }
    const cleanupSignal = (): void => {
      input.signal?.removeEventListener('abort', onParentAbort);
    };
    const defaultAuthorize = (): void => {
      this.security?.acquireHostExecutionWitness(input.ownerUserId);
    };
    this.runsByTokenHash.set(hash, {
      tokenBuffer,
      sessionId: input.sessionId,
      runId: input.runId,
      ownerUserId: input.ownerUserId,
      providerId: input.providerId,
      modelId: input.modelId,
      controller,
      cleanupSignal,
      authorizeDispatch: input.authorizeDispatch ?? defaultAuthorize,
    });
    this.tokenHashByRunId.set(input.runId, hash);
    return { baseUrl: this.baseUrl, ephemeralToken };
  }

  revokeRun(runId: RunId): void {
    const hash = this.tokenHashByRunId.get(runId);
    if (hash === undefined) return;
    this.tokenHashByRunId.delete(runId);
    const entry = this.runsByTokenHash.get(hash);
    if (entry !== undefined) {
      this.runsByTokenHash.delete(hash);
      entry.cleanupSignal();
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(new YiDotError('INTERNAL_ERROR', 'Run revoked', 409));
      }
    }
  }

  async close(): Promise<void> {
    for (const entry of this.runsByTokenHash.values()) {
      entry.cleanupSignal();
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(new YiDotError('INTERNAL_ERROR', 'Proxy closing', 503));
      }
    }
    this.runsByTokenHash.clear();
    this.tokenHashByRunId.clear();
    const server = this.server;
    this.server = null;
    if (server !== null) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  private authenticateToken(authHeader: string | undefined): RegisteredRun | null {
    if (authHeader === undefined || !authHeader.startsWith('Bearer ')) return null;
    const rawToken = authHeader.slice('Bearer '.length).trim();
    if (rawToken.length === 0) return null;
    const candidateBuf = Buffer.from(rawToken, 'utf8');
    const hash = crypto.createHash('sha256').update(candidateBuf).digest('hex');
    const entry = this.runsByTokenHash.get(hash);
    if (entry === undefined) return null;
    if (candidateBuf.byteLength !== entry.tokenBuffer.byteLength) return null;
    return crypto.timingSafeEqual(candidateBuf, entry.tokenBuffer) ? entry : null;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.method !== 'POST' || req.url !== '/v1/complete') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 'NOT_FOUND', message: 'Unknown proxy route' }));
      return;
    }

    const registered = this.authenticateToken(req.headers.authorization);
    if (registered === null) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 'UNAUTHORIZED', message: 'Invalid ephemeral token' }));
      return;
    }

    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
      }
      const rawJson: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const body = ProxyRequestSchema.parse(rawJson);

      const enqueuedAtMs = Date.now();
      const result = await this.transport.dispatch({
        sessionId: registered.sessionId,
        runId: registered.runId,
        providerId: registered.providerId,
        modelId: registered.modelId,
        enqueuedAtMs,
        parentSignal: registered.controller.signal,
        authorizeDispatch: async () => {
          // Live authorization gate supplied by TurnOrchestrator (active owner for container; active admin + fence for host)
          await registered.authorizeDispatch();
        },
        invoke: async (opts) =>
          this.invokeProvider({
            sessionId: registered.sessionId,
            runId: registered.runId,
            ownerUserId: registered.ownerUserId,
            providerId: registered.providerId,
            modelId: registered.modelId,
            prompt: body.prompt,
            systemPrompt: body.systemPrompt ?? '',
            tools: body.tools,
            exchanges: body.exchanges,
            priorMessages: body.priorMessages,
            signal: opts.signal,
          }),
      });

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          text: result.text,
          toolCalls: result.toolCalls,
          stopReason: result.stopReason,
          usage: {
            inputTokens: result.inputTokens,
            outputTokens: result.outputTokens,
            cacheReadInputTokens: result.cacheReadTokens,
            costUsd: result.costUsd,
          },
        }),
      );
    } catch (error) {
      const status = error instanceof YiDotError ? error.httpStatus : 500;
      const code = error instanceof YiDotError ? error.code : 'INTERNAL_ERROR';
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          code,
          message: error instanceof Error ? error.message : 'proxy_error',
        }),
      );
    }
  }
}
