import http from 'node:http';
import type { SecurityKernel } from '@yidot/core';
import { YiDotError, parseSessionId } from '@yidot/protocol';
import { z } from 'zod';
import type { TurnOrchestrator } from '../orchestration/turn-orchestrator.js';
import { SingleTurnRequestSchema } from '../types.js';

const POST_MESSAGES_RE = /^\/api\/sessions\/([^/]+)\/messages$/;
const GET_SNAPSHOT_RE = /^\/api\/sessions\/([^/]+)\/snapshot$/;

export interface SingleTurnGatewayOptions {
  readonly security: SecurityKernel;
  readonly orchestrator: TurnOrchestrator;
}

/**
 * Thin native node:http single-turn gateway (zero external web framework required in Slice 1).
 * Parses every input once via Zod and authenticates cookies via L6 SecurityKernel.
 */
export class SingleTurnGateway {
  private readonly security: SecurityKernel;
  private readonly orchestrator: TurnOrchestrator;
  private server: http.Server | null = null;

  constructor(options: SingleTurnGatewayOptions) {
    this.security = options.security;
    this.orchestrator = options.orchestrator;
  }

  async listen(port = 0): Promise<number> {
    if (this.server !== null) {
      throw new YiDotError('INTERNAL_ERROR', 'Gateway already listening', 500);
    }
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.server = server;
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
    const addr = server.address();
    if (addr === null || typeof addr === 'string') {
      throw new YiDotError('INTERNAL_ERROR', 'Unexpected gateway address', 500);
    }
    return addr.port;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server !== null) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const urlPath = (req.url ?? '/').split('?')[0] ?? '/';
      const postMatch = req.method === 'POST' ? POST_MESSAGES_RE.exec(urlPath) : null;
      if (postMatch !== null && postMatch[1] !== undefined) {
        const actor = this.security.authenticateCookie(req.headers.cookie, 'http');
        const sessionId = parseSessionId(decodeURIComponent(postMatch[1]));
        const body = await this.readJsonBody(req);
        const parsed = SingleTurnRequestSchema.parse(body);
        const result = await this.orchestrator.handleTurn(actor, sessionId, parsed);
        this.sendJson(res, 200, result);
        return;
      }

      const snapMatch = req.method === 'GET' ? GET_SNAPSHOT_RE.exec(urlPath) : null;
      if (snapMatch !== null && snapMatch[1] !== undefined) {
        const actor = this.security.authenticateCookie(req.headers.cookie, 'http');
        const sessionId = parseSessionId(decodeURIComponent(snapMatch[1]));
        const snapshot = this.orchestrator.getSnapshot(actor, sessionId);
        this.sendJson(res, 200, snapshot);
        return;
      }

      this.sendJson(res, 404, { code: 'NOT_FOUND', message: 'Route not found' });
    } catch (error) {
      if (error instanceof YiDotError) {
        this.sendJson(res, error.httpStatus, { code: error.code, message: error.message });
        return;
      }
      if (error instanceof z.ZodError) {
        this.sendJson(res, 400, { code: 'VALIDATION_FAILED', message: error.message });
        return;
      }
      this.sendJson(res, 500, {
        code: 'INTERNAL_ERROR',
        message: error instanceof Error ? error.message : 'internal_error',
      });
    }
  }

  private async readJsonBody(req: http.IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    if (raw.length === 0) return {};
    const parsed: unknown = JSON.parse(raw);
    return parsed;
  }

  private sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  }
}
