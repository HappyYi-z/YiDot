import http from 'node:http';
import type { Duplex } from 'node:stream';
import type { AuthPrincipal } from '@yidot/core';
import { YiDotError, parseSessionId, type StreamEvent, type UserId } from '@yidot/protocol';
import WebSocket, { WebSocketServer } from 'ws';
import { z } from 'zod';
import { mapErrorToHttp, sendJson, type RouteServices } from './http-utils.js';
import { handleCoreRoutes } from './routes-core.js';
import { handleWebSupportRoutes } from './routes-web.js';
import { handleWorkRoutes } from './routes-work.js';
import { serveStaticWeb } from './static-web.js';

const WsClientCommandSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('subscribe'), sessionId: z.string().min(1).max(128) }),
  z.object({ type: z.literal('unsubscribe'), sessionId: z.string().min(1).max(128) }),
  z.object({ type: z.literal('ping') }),
]);

interface WsClientEntry {
  readonly ws: WebSocket;
  readonly principal: AuthPrincipal;
  readonly sessions: Set<string>;
}

export interface HttpWsGatewayOptions {
  readonly services: RouteServices;
  readonly allowedOrigins: readonly string[];
  readonly staticWebDir?: string;
}

/**
 * Canonical HTTP + WebSocket gateway (noServer ws mounted on node:http).
 * Enforces CSWSH Origin allowlist + Cookie auth during HTTP Upgrade (INV-L6-01),
 * and pushes per-session monotonic seq numbers with StreamEvent frames.
 */
export class HttpWsGateway {
  private readonly services: RouteServices;
  private readonly allowedOrigins: readonly string[];
  private readonly staticWebDir: string | undefined;
  private readonly wss = new WebSocketServer({ noServer: true });
  private readonly clients = new Set<WsClientEntry>();
  private readonly sessionSeq = new Map<string, number>();
  private server: http.Server | null = null;
  private paused = false;

  constructor(options: HttpWsGatewayOptions) {
    this.services = options.services;
    this.allowedOrigins = [...options.allowedOrigins];
    this.staticWebDir = options.staticWebDir;
  }

  getLatestSeq(sessionId: string): number {
    return this.sessionSeq.get(sessionId) ?? 0;
  }

  get isPaused(): boolean {
    return this.paused;
  }

  async listen(port = 0, host = '127.0.0.1'): Promise<number> {
    if (this.server !== null) {
      throw new YiDotError('INTERNAL_ERROR', 'Gateway is already listening', 500);
    }
    const server = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    server.on('upgrade', (req, socket, head) => {
      this.handleUpgrade(req, socket, head);
    });
    this.server = server;
    await new Promise<void>((resolve) => server.listen(port, host, resolve));
    const addr = server.address();
    if (addr === null || typeof addr === 'string') {
      throw new YiDotError('INTERNAL_ERROR', 'Unexpected gateway address', 500);
    }
    return addr.port;
  }

  pauseInbound(): void {
    this.paused = true;
  }

  disconnectAuthSession(authSessionId: string): void {
    for (const client of [...this.clients]) {
      if (client.principal.authSessionId === authSessionId) {
        this.clients.delete(client);
        client.ws.close(4401, 'session_revoked');
      }
    }
  }

  broadcastStreamEvent(ownerUserId: UserId, event: StreamEvent): number {
    const seq = (this.sessionSeq.get(event.sessionId) ?? 0) + 1;
    this.sessionSeq.set(event.sessionId, seq);
    const frame = JSON.stringify({ seq, event });
    for (const client of [...this.clients]) {
      if (
        client.principal.userId === ownerUserId &&
        client.sessions.has(event.sessionId) &&
        client.ws.readyState === WebSocket.OPEN
      ) {
        try {
          this.services.security.assertAuthSessionActive(client.principal);
        } catch {
          this.clients.delete(client);
          client.ws.close(4401, 'unauthorized');
          continue;
        }
        client.ws.send(frame);
      }
    }
    return seq;
  }

  async close(): Promise<void> {
    this.paused = true;
    for (const client of this.clients) {
      client.ws.close(1001, 'server_shutdown');
    }
    this.clients.clear();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    const server = this.server;
    this.server = null;
    if (server !== null) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      const urlPath = parsedUrl.pathname;
      if (this.paused && (req.method ?? 'GET') !== 'GET') {
        sendJson(res, 503, { code: 'INTERNAL_ERROR', message: 'Server is shutting down' });
        return;
      }
      if (urlPath === '/api/health') {
        sendJson(res, 200, { ok: true, paused: this.paused });
        return;
      }
      if (await handleCoreRoutes(this.services, req, res, urlPath, parsedUrl.searchParams)) {
        return;
      }
      if (await handleWorkRoutes(this.services, req, res, urlPath)) {
        return;
      }
      if (await handleWebSupportRoutes(this.services, req, res, urlPath, parsedUrl.searchParams)) {
        return;
      }
      if (this.staticWebDir !== undefined && serveStaticWeb(this.staticWebDir, req, res, urlPath)) {
        return;
      }
      sendJson(res, 404, { code: 'NOT_FOUND', message: 'Route not found' });
    } catch (error) {
      const mapped = mapErrorToHttp(error);
      sendJson(res, mapped.status, mapped.body);
    }
  }

  private handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    const urlPath = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (urlPath !== '/api/ws' || this.paused) {
      const status = this.paused ? 503 : 404;
      socket.write(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }

    let principal: AuthPrincipal;
    try {
      principal = this.services.security.verifyWebSocketUpgrade({
        originHeader: req.headers.origin,
        cookieHeader: req.headers.cookie,
        allowedOrigins: this.allowedOrigins,
      });
    } catch (error) {
      const status = error instanceof YiDotError ? error.httpStatus : 403;
      const reason = status === 401 ? 'Unauthorized' : 'Forbidden';
      socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      const entry: WsClientEntry = { ws, principal, sessions: new Set() };
      this.clients.add(entry);
      ws.on('close', () => {
        this.clients.delete(entry);
      });
      ws.on('error', () => {
        this.clients.delete(entry);
      });
      ws.on('message', (data) => {
        const text = Buffer.isBuffer(data)
          ? data.toString('utf8')
          : Array.isArray(data)
            ? Buffer.concat(data).toString('utf8')
            : Buffer.from(data).toString('utf8');
        try {
          const parsed = WsClientCommandSchema.parse(JSON.parse(text));
          this.services.security.assertAuthSessionActive(entry.principal);
          switch (parsed.type) {
            case 'ping':
              ws.send(JSON.stringify({ type: 'pong' }));
              break;
            case 'subscribe': {
              const sid = parseSessionId(parsed.sessionId);
              this.services.security.authorizeResource(entry.principal, { kind: 'session', id: sid }, 'read');
              entry.sessions.add(sid);
              ws.send(JSON.stringify({ type: 'subscribed', sessionId: sid }));
              break;
            }
            case 'unsubscribe':
              entry.sessions.delete(parsed.sessionId);
              break;
          }
        } catch (err) {
          if (err instanceof YiDotError) {
            ws.send(JSON.stringify({ type: 'error', code: err.code }));
            if (err.code === 'UNAUTHORIZED') {
              this.clients.delete(entry);
              ws.close(4401, 'unauthorized');
            }
            return;
          }
          ws.send(JSON.stringify({ type: 'error', code: 'VALIDATION_FAILED' }));
        }
      });
    });
  }
}
