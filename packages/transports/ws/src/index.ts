import type { IncomingMessage, Server as HttpServer } from 'node:http';
import { type GameEngine, type SocketHandle, generateShortId } from '@game-platform/engine';
import { MAX_MESSAGE_BYTES } from '@game-platform/protocol';
import { type RawData, WebSocket, WebSocketServer } from 'ws';

export interface WsTransportOptions {
  /** HTTP server to attach upgrade handling to (mutually exclusive with port). */
  server?: HttpServer;
  /** Standalone port to bind if no HTTP server is provided. */
  port?: number;
  /** WebSocket upgrade path (default '/ws'). */
  path?: string;
  /** Hard frame size cap enforced at the socket layer (default 8192 bytes). */
  maxPayload?: number;
  /** Optional per-IP concurrent socket cap (0 = unlimited, useful for local load testing). */
  maxConnectionsPerIp?: number;
  /** Disable perMessageDeflate for lower CPU & memory at 4,000+ sockets (default false). */
  perMessageDeflate?: boolean;
}

class WsSocketHandle implements SocketHandle {
  readonly id: string;

  constructor(private readonly ws: WebSocket) {
    this.id = generateShortId('ws');
  }

  get isOpen(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  get bufferedAmount(): number {
    return this.ws.bufferedAmount;
  }

  send(data: string): void {
    if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(data);
    }
  }

  close(code?: number, reason?: string): void {
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.close(code, reason);
    }
  }
}

function getClientIp(req: IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0]!.trim();
  }
  return req.socket.remoteAddress ?? 'unknown';
}

export interface WsTransportInstance {
  readonly wss: WebSocketServer;
  close(): Promise<void>;
}

/**
 * Production Node.js `ws` transport adapter.
 * Connects raw RFC 6455 WebSockets directly to the transport-agnostic `GameEngine`.
 */
export function attachWsTransport(
  engine: GameEngine,
  options: WsTransportOptions,
): WsTransportInstance {
  const maxConnectionsPerIp = options.maxConnectionsPerIp ?? 0;
  const ipCounts = new Map<string, number>();

  const wss = new WebSocketServer({
    server: options.server,
    port: options.server ? undefined : options.port,
    path: options.path ?? '/ws',
    maxPayload: options.maxPayload ?? MAX_MESSAGE_BYTES,
    perMessageDeflate: options.perMessageDeflate ?? false,
  });

  wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
    const ip = getClientIp(req);
    if (maxConnectionsPerIp > 0) {
      const current = ipCounts.get(ip) ?? 0;
      if (current >= maxConnectionsPerIp) {
        ws.close(1008, 'Too many connections from this IP');
        return;
      }
      ipCounts.set(ip, current + 1);
    }

    const handle = new WsSocketHandle(ws);
    engine.onConnect(handle);

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        ws.close(1003, 'Binary frames are not supported');
        return;
      }
      const raw = typeof data === 'string' ? data : data.toString('utf8');
      engine.onMessage(handle, raw);
    });

    const cleanup = () => {
      if (maxConnectionsPerIp > 0) {
        const current = ipCounts.get(ip) ?? 1;
        if (current <= 1) ipCounts.delete(ip);
        else ipCounts.set(ip, current - 1);
      }
      engine.onClose(handle);
    };

    ws.on('close', cleanup);
    ws.on('error', () => {
      ws.terminate();
    });
  });

  return {
    wss,
    close: () =>
      new Promise<void>((resolve, reject) => {
        for (const client of wss.clients) {
          client.terminate();
        }
        wss.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
