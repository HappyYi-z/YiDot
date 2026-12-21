declare module 'ws' {
  import type { IncomingMessage } from 'node:http';
  import type { Duplex } from 'node:stream';

  export interface WebSocketOptions {
    readonly headers?: Readonly<Record<string, string>>;
  }

  export type RawData = Buffer | ArrayBuffer | Buffer[];

  export default class WebSocket {
    static readonly OPEN: 1;
    readonly readyState: number;
    constructor(address: string, options?: WebSocketOptions);
    send(data: string): void;
    close(code?: number, reason?: string): void;
    on(event: 'message', listener: (data: RawData) => void): this;
    on(event: 'close', listener: () => void): this;
    on(event: 'error', listener: (err: Error) => void): this;
    once(event: 'open', listener: () => void): this;
    once(event: 'error', listener: (err: Error) => void): this;
    once(
      event: 'unexpected-response',
      listener: (req: IncomingMessage, res: IncomingMessage) => void,
    ): this;
  }

  export interface WebSocketServerOptions {
    readonly noServer?: boolean;
  }

  export class WebSocketServer {
    constructor(options?: WebSocketServerOptions);
    handleUpgrade(
      req: IncomingMessage,
      socket: Duplex,
      head: Buffer,
      callback: (ws: WebSocket, request: IncomingMessage) => void,
    ): void;
    close(callback?: (err?: Error) => void): void;
  }
}
