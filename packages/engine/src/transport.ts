/**
 * Runtime-agnostic WebSocket abstraction.
 * Any WebSocket server (Node `ws`, `uWebSockets.js`, Bun, Deno, Cloudflare Durable Objects)
 * can run the entire GameEngine by wrapping its native socket in this 5-member interface.
 */
export interface SocketHandle {
  readonly id: string;
  readonly isOpen: boolean;
  readonly bufferedAmount: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface Clock {
  now(): number;
}

export const systemClock: Clock = {
  now: () => Date.now(),
};

/**
 * Generates cryptographically strong hex tokens using Web Standard Crypto
 * (works natively in Node 19+, Bun, Deno, and Cloudflare Workers).
 */
export function generateSecureToken(bytes = 24): string {
  const buf = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(buf);
  let out = '';
  for (let i = 0; i < buf.length; i++) {
    out += buf[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

export function generateShortId(prefix = 'p'): string {
  return `${prefix}_${generateSecureToken(6)}`;
}

const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateRoomCode(length = 6): string {
  const buf = new Uint8Array(length);
  globalThis.crypto.getRandomValues(buf);
  let code = '';
  for (let i = 0; i < length; i++) {
    code += ROOM_CODE_ALPHABET[buf[i]! % ROOM_CODE_ALPHABET.length];
  }
  return code;
}

export function generateUint32Seed(): number {
  const buf = new Uint32Array(1);
  globalThis.crypto.getRandomValues(buf);
  return buf[0]! >>> 0;
}
