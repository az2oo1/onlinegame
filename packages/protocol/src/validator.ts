import type { C2SMessage } from './types.js';

export const MAX_MESSAGE_BYTES = 8192;
export const MAX_PLAYER_NAME_LEN = 24;
export const MAX_ACTION_ID_LEN = 64;
export const MAX_PAYLOAD_KEYS = 16;

export type ParseResult =
  | { ok: true; message: C2SMessage }
  | { ok: false; code: 'INVALID_MESSAGE' | 'PAYLOAD_TOO_LARGE'; reason: string };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function sanitizeName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  if (trimmed.length < 1 || trimmed.length > MAX_PLAYER_NAME_LEN) return null;
  return trimmed;
}

function isValidRoomCode(raw: unknown): raw is string {
  return typeof raw === 'string' && /^[A-Z0-9]{4,10}$/.test(raw.trim().toUpperCase());
}

function sanitizeUniversityId(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim().toLowerCase();
  if (!/^[a-z0-9_-]{2,24}$/.test(clean)) return undefined;
  return clean;
}

/**
 * Strictly parses and validates raw client JSON frames.
 * Rejects oversized frames, prototype pollution keys, malformed types, and extra untrusted fields.
 */
export function parseC2SMessage(raw: string): ParseResult {
  if (typeof raw !== 'string') {
    return { ok: false, code: 'INVALID_MESSAGE', reason: 'Message must be a UTF-8 string' };
  }
  if (raw.length > MAX_MESSAGE_BYTES) {
    return { ok: false, code: 'PAYLOAD_TOO_LARGE', reason: `Exceeds ${MAX_MESSAGE_BYTES} byte limit` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, code: 'INVALID_MESSAGE', reason: 'Malformed JSON' };
  }

  if (!isPlainObject(parsed) || typeof parsed.type !== 'string') {
    return { ok: false, code: 'INVALID_MESSAGE', reason: 'Missing message type' };
  }

  switch (parsed.type) {
    case 'CLOCK_PING': {
      if (!isFiniteNumber(parsed.pingId) || !isFiniteNumber(parsed.clientSendTs)) {
        return { ok: false, code: 'INVALID_MESSAGE', reason: 'Invalid CLOCK_PING fields' };
      }
      return {
        ok: true,
        message: {
          type: 'CLOCK_PING',
          pingId: Math.trunc(parsed.pingId),
          clientSendTs: parsed.clientSendTs,
        },
      };
    }

    case 'HEARTBEAT_PONG': {
      if (!isFiniteNumber(parsed.nonce)) {
        return { ok: false, code: 'INVALID_MESSAGE', reason: 'Invalid HEARTBEAT_PONG nonce' };
      }
      return {
        ok: true,
        message: {
          type: 'HEARTBEAT_PONG',
          nonce: Math.trunc(parsed.nonce),
        },
      };
    }

    case 'CREATE_ROOM': {
      const playerName = sanitizeName(parsed.playerName);
      if (!playerName) {
        return { ok: false, code: 'INVALID_MESSAGE', reason: 'Player name must be 1-24 characters' };
      }
      let settings: { maxPlayers?: number; totalRounds?: number; gameIds?: string[] } | undefined;
      if (parsed.settings !== undefined) {
        if (!isPlainObject(parsed.settings)) {
          return { ok: false, code: 'INVALID_MESSAGE', reason: 'Invalid settings object' };
        }
        settings = {};
        if (parsed.settings.maxPlayers !== undefined) {
          if (!isFiniteNumber(parsed.settings.maxPlayers) || parsed.settings.maxPlayers < 2 || parsed.settings.maxPlayers > 200) {
            return { ok: false, code: 'INVALID_MESSAGE', reason: 'maxPlayers must be between 2 and 200' };
          }
          settings.maxPlayers = Math.trunc(parsed.settings.maxPlayers);
        }
        if (parsed.settings.totalRounds !== undefined) {
          if (!isFiniteNumber(parsed.settings.totalRounds) || parsed.settings.totalRounds < 1 || parsed.settings.totalRounds > 20) {
            return { ok: false, code: 'INVALID_MESSAGE', reason: 'totalRounds must be between 1 and 20' };
          }
          settings.totalRounds = Math.trunc(parsed.settings.totalRounds);
        }
        if (parsed.settings.gameIds !== undefined) {
          if (
            !Array.isArray(parsed.settings.gameIds) ||
            parsed.settings.gameIds.length === 0 ||
            parsed.settings.gameIds.length > 20 ||
            !parsed.settings.gameIds.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 40)
          ) {
            return { ok: false, code: 'INVALID_MESSAGE', reason: 'Invalid gameIds list' };
          }
          settings.gameIds = parsed.settings.gameIds;
        }
      }
      const universityId = sanitizeUniversityId(parsed.universityId);
      return {
        ok: true,
        message: { type: 'CREATE_ROOM', playerName, ...(universityId ? { universityId } : {}), settings },
      };
    }

    case 'JOIN_ROOM': {
      const playerName = sanitizeName(parsed.playerName);
      if (!playerName || !isValidRoomCode(parsed.roomCode)) {
        return { ok: false, code: 'INVALID_MESSAGE', reason: 'Invalid roomCode or playerName' };
      }
      const universityId = sanitizeUniversityId(parsed.universityId);
      return {
        ok: true,
        message: {
          type: 'JOIN_ROOM',
          roomCode: parsed.roomCode.trim().toUpperCase(),
          playerName,
          ...(universityId ? { universityId } : {}),
        },
      };
    }

    case 'RECONNECT': {
      if (
        !isValidRoomCode(parsed.roomCode) ||
        typeof parsed.sessionToken !== 'string' ||
        parsed.sessionToken.length < 16 ||
        parsed.sessionToken.length > 128 ||
        !isFiniteNumber(parsed.lastSeq) ||
        parsed.lastSeq < 0
      ) {
        return { ok: false, code: 'INVALID_MESSAGE', reason: 'Invalid RECONNECT payload' };
      }
      return {
        ok: true,
        message: {
          type: 'RECONNECT',
          roomCode: parsed.roomCode.trim().toUpperCase(),
          sessionToken: parsed.sessionToken,
          lastSeq: Math.trunc(parsed.lastSeq),
        },
      };
    }

    case 'START_GAME':
      return { ok: true, message: { type: 'START_GAME' } };

    case 'PLAY_AGAIN':
      return { ok: true, message: { type: 'PLAY_AGAIN' } };

    case 'LEAVE_ROOM':
      return { ok: true, message: { type: 'LEAVE_ROOM' } };

    case 'GAME_INPUT': {
      if (
        !isFiniteNumber(parsed.roundIndex) ||
        parsed.roundIndex < 0 ||
        typeof parsed.actionId !== 'string' ||
        parsed.actionId.length < 1 ||
        parsed.actionId.length > MAX_ACTION_ID_LEN ||
        !isFiniteNumber(parsed.clientActionServerTs) ||
        !isPlainObject(parsed.payload)
      ) {
        return { ok: false, code: 'INVALID_MESSAGE', reason: 'Invalid GAME_INPUT fields' };
      }
      const keys = Object.keys(parsed.payload);
      if (keys.length > MAX_PAYLOAD_KEYS) {
        return { ok: false, code: 'INVALID_MESSAGE', reason: 'Too many payload fields' };
      }
      const safePayload: Record<string, unknown> = Object.create(null);
      for (const k of keys) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        const val = parsed.payload[k];
        if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean' || val === null) {
          safePayload[k] = val;
        } else {
          return { ok: false, code: 'INVALID_MESSAGE', reason: `Unsupported payload value type for key "${k}"` };
        }
      }
      return {
        ok: true,
        message: {
          type: 'GAME_INPUT',
          roundIndex: Math.trunc(parsed.roundIndex),
          actionId: parsed.actionId,
          clientActionServerTs: parsed.clientActionServerTs,
          payload: safePayload,
        },
      };
    }

    default:
      return { ok: false, code: 'INVALID_MESSAGE', reason: `Unknown message type: ${String(parsed.type).slice(0, 32)}` };
  }
}
