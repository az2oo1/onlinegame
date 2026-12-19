import { type GameEngine, type SocketHandle, generateShortId } from '@game-platform/engine';

// ============================================================================
// 1. Bun native ServerWebSocket adapter (`Bun.serve({ websocket: ... })`)
// ============================================================================

export interface BunSocketLike {
  data?: { handle?: SocketHandle };
  readyState: number;
  send(data: string): number;
  close(code?: number, reason?: string): void;
  getBufferedAmount?(): number;
}

export function createBunWebSocketHandler(engine: GameEngine) {
  return {
    open(ws: BunSocketLike) {
      const handle: SocketHandle = {
        id: generateShortId('bun'),
        get isOpen() {
          return ws.readyState === 1;
        },
        get bufferedAmount() {
          return ws.getBufferedAmount ? ws.getBufferedAmount() : 0;
        },
        send(data: string) {
          ws.send(data);
        },
        close(code?: number, reason?: string) {
          ws.close(code, reason);
        },
      };
      ws.data = { ...(ws.data ?? {}), handle };
      engine.onConnect(handle);
    },
    message(ws: BunSocketLike, message: string | Uint8Array) {
      const handle = ws.data?.handle;
      if (!handle) return;
      const raw = typeof message === 'string' ? message : new TextDecoder().decode(message);
      engine.onMessage(handle, raw);
    },
    close(ws: BunSocketLike) {
      const handle = ws.data?.handle;
      if (handle) engine.onClose(handle);
    },
  };
}

// ============================================================================
// 2. Deno native WebSocket adapter (`Deno.upgradeWebSocket(req)`)
// ============================================================================

export interface StandardWebSocketLike {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (ev: { data?: unknown }) => void): void;
}

export function attachDenoWebSocket(engine: GameEngine, ws: StandardWebSocketLike): SocketHandle {
  const handle: SocketHandle = {
    id: generateShortId('deno'),
    get isOpen() {
      return ws.readyState === 1;
    },
    get bufferedAmount() {
      return ws.bufferedAmount;
    },
    send(data: string) {
      ws.send(data);
    },
    close(code?: number, reason?: string) {
      ws.close(code, reason);
    },
  };

  ws.addEventListener('open', () => engine.onConnect(handle));
  ws.addEventListener('message', (ev) => {
    if (typeof ev.data === 'string') {
      engine.onMessage(handle, ev.data);
    }
  });
  ws.addEventListener('close', () => engine.onClose(handle));
  return handle;
}

// ============================================================================
// 3. Cloudflare Durable Object WebSocket adapter (Hibernation-ready bridge)
// ============================================================================

export interface CloudflareWebSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  serializeAttachment?(attachment: unknown): void;
  deserializeAttachment?(): unknown;
}

/**
 * Bridges Cloudflare Durable Objects WebSockets to `GameEngine`.
 * Each Durable Object instance can host one room (pinned by roomCode via `idFromName(roomCode)`).
 */
export class CloudflareDurableObjectBridge {
  private readonly handles = new WeakMap<CloudflareWebSocketLike, SocketHandle>();

  constructor(private readonly engine: GameEngine) {}

  registerSocket(ws: CloudflareWebSocketLike): SocketHandle {
    let open = true;
    const id = generateShortId('cf');
    const handle: SocketHandle = {
      id,
      get isOpen() {
        return open;
      },
      get bufferedAmount() {
        return 0;
      },
      send(data: string) {
        if (open) ws.send(data);
      },
      close(code?: number, reason?: string) {
        if (!open) return;
        open = false;
        ws.close(code, reason);
      },
    };
    this.handles.set(ws, handle);
    ws.serializeAttachment?.({ socketId: id });
    this.engine.onConnect(handle);
    return handle;
  }

  onWebSocketMessage(ws: CloudflareWebSocketLike, message: string | ArrayBuffer): void {
    const handle = this.handles.get(ws);
    if (!handle) return;
    const raw = typeof message === 'string' ? message : new TextDecoder().decode(message);
    this.engine.onMessage(handle, raw);
  }

  onWebSocketClose(ws: CloudflareWebSocketLike): void {
    const handle = this.handles.get(ws);
    if (!handle) return;
    this.handles.delete(ws);
    this.engine.onClose(handle);
  }
}

// ============================================================================
// 4. uWebSockets.js adapter (`uWS.App().ws('/ws', createUWebSocketsBehavior(engine))`)
// ============================================================================

export interface UWebSocketLike {
  getUserData(): { handle?: SocketHandle };
  getBufferedAmount(): number;
  send(data: string, isBinary?: boolean): number;
  end(code?: number, shortMessage?: string): void;
}

export function createUWebSocketsBehavior(engine: GameEngine, maxPayloadLength = 8192) {
  const decoder = new TextDecoder();
  return {
    maxPayloadLength,
    idleTimeout: 30,
    open(ws: UWebSocketLike) {
      let open = true;
      const handle: SocketHandle = {
        id: generateShortId('uws'),
        get isOpen() {
          return open;
        },
        get bufferedAmount() {
          return open ? ws.getBufferedAmount() : 0;
        },
        send(data: string) {
          if (open) ws.send(data, false);
        },
        close(code?: number, reason?: string) {
          if (!open) return;
          open = false;
          ws.end(code, reason);
        },
      };
      ws.getUserData().handle = handle;
      engine.onConnect(handle);
    },
    message(ws: UWebSocketLike, message: ArrayBuffer, isBinary: boolean) {
      if (isBinary) return;
      const handle = ws.getUserData().handle;
      if (!handle) return;
      engine.onMessage(handle, decoder.decode(message));
    },
    close(ws: UWebSocketLike) {
      const handle = ws.getUserData().handle;
      if (handle) engine.onClose(handle);
    },
  };
}
