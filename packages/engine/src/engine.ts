import {
  type C2SMessage,
  type ErrorCode,
  type RoomSettings,
  type S2CClockPong,
  type S2CError,
  type S2CHeartbeatPing,
  type S2CJoined,
  type S2CReconnectAck,
  type S2CWelcome,
  parseC2SMessage,
} from '@game-platform/protocol';
import { TokenBucketRateLimiter } from './rate-limiter.js';
import type { GameRegistry } from './registry.js';
import { Room } from './room.js';
import {
  type Clock,
  type SocketHandle,
  generateRoomCode,
  generateSecureToken,
  systemClock,
} from './transport.js';

export interface EngineOptions {
  clock?: Clock;
  defaultRoomSettings?: Partial<RoomSettings>;
  /** Rate limit burst per socket (default 35 messages). */
  rateLimitBurst?: number;
  /** Sustained rate limit per socket per second (default 18 msgs/sec). */
  rateLimitPerSec?: number;
  /** Consecutive rate limit violations before disconnect (default 15). */
  maxRateViolations?: number;
  /** Heartbeat sweep interval in ms (default 5000ms; 0 disables background sweep). */
  heartbeatIntervalMs?: number;
  /** Disconnect socket if no pong received for this duration (default 20000ms). */
  heartbeatTimeoutMs?: number;
  dataRevealLeadMs?: number;
  progressThrottleMs?: number;
  emptyRoomTtlMs?: number;
}

interface ConnectionState {
  readonly socket: SocketHandle;
  readonly rateLimiter: TokenBucketRateLimiter;
  roomCode: string | null;
  playerId: string | null;
  verifiedHalfRttMs: number;
  pendingPingNonce: number | null;
  pendingPingSentTs: number;
  lastPongTs: number;
}

export interface UniversityStanding {
  universityId: string;
  points: number;
  roundsScored: number;
  uniquePlayers: number;
}

export interface EngineMetrics {
  activeRooms: number;
  activeConnections: number;
  totalPlayers: number;
  totalMessagesProcessed: number;
  totalRateLimited: number;
  totalInvalidMessages: number;
  roomsByPhase: Record<string, number>;
}

const DEFAULT_SETTINGS: RoomSettings = {
  maxPlayers: 8,
  totalRounds: 4,
  gameIds: [],
  prepareLeadMs: 2000,
  resultsDurationMs: 4500,
  reconnectGraceMs: 15_000,
  networkGraceMs: 350,
};

/**
 * Authoritative, 100% transport-agnostic real-time game engine.
 * Plug any WebSocket server into `onConnect`, `onMessage`, `onClose`.
 */
export class GameEngine {
  private readonly clock: Clock;
  private readonly defaultSettings: RoomSettings;
  private readonly connections = new Map<string, ConnectionState>();
  private readonly rooms = new Map<string, Room>();
  private readonly sessionIndex = new Map<string, { roomCode: string; playerId: string }>();
  private readonly universityTotals = new Map<
    string,
    { points: number; roundsScored: number; players: Set<string> }
  >();

  private readonly rateLimitBurst: number;
  private readonly rateLimitPerSec: number;
  private readonly maxRateViolations: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly dataRevealLeadMs: number;
  private readonly progressThrottleMs: number;
  private readonly emptyRoomTtlMs: number;

  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private nextPingNonce = 1;

  // Lightweight telemetry counters
  private totalMessagesProcessed = 0;
  private totalRateLimited = 0;
  private totalInvalidMessages = 0;

  constructor(
    readonly registry: GameRegistry,
    options: EngineOptions = {},
  ) {
    this.clock = options.clock ?? systemClock;
    this.defaultSettings = {
      ...DEFAULT_SETTINGS,
      gameIds: registry.listIds(),
      ...options.defaultRoomSettings,
    };
    this.rateLimitBurst = options.rateLimitBurst ?? 35;
    this.rateLimitPerSec = options.rateLimitPerSec ?? 18;
    this.maxRateViolations = options.maxRateViolations ?? 15;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 20_000;
    this.dataRevealLeadMs = options.dataRevealLeadMs ?? 450;
    this.progressThrottleMs = options.progressThrottleMs ?? 150;
    this.emptyRoomTtlMs = options.emptyRoomTtlMs ?? 30_000;

    const hbInterval = options.heartbeatIntervalMs ?? 5_000;
    if (hbInterval > 0) {
      // Single global timer across ALL sockets (scales cleanly to 4,000+ sockets)
      this.heartbeatTimer = setInterval(() => this.runHeartbeatSweep(), hbInterval);
      if (typeof this.heartbeatTimer === 'object' && 'unref' in this.heartbeatTimer) {
        this.heartbeatTimer.unref();
      }
    }
  }

  onConnect(socket: SocketHandle): void {
    const now = this.clock.now();
    const conn: ConnectionState = {
      socket,
      rateLimiter: new TokenBucketRateLimiter(
        this.rateLimitBurst,
        this.rateLimitPerSec,
        this.maxRateViolations,
        now,
      ),
      roomCode: null,
      playerId: null,
      verifiedHalfRttMs: 0,
      pendingPingNonce: null,
      pendingPingSentTs: 0,
      lastPongTs: now,
    };
    this.connections.set(socket.id, conn);

    const welcome: S2CWelcome = {
      type: 'WELCOME',
      connectionId: socket.id,
      serverNow: now,
      availableGames: this.registry.listMetadata(),
    };
    this.safeSend(socket, JSON.stringify(welcome));

    // Send an immediate server-initiated ping to establish verified RTT early
    this.sendHeartbeatPing(conn, now);
  }

  onMessage(socket: SocketHandle, raw: string): void {
    const conn = this.connections.get(socket.id);
    if (!conn) return;

    const now = this.clock.now();
    const rate = conn.rateLimiter.consume(now);
    if (!rate.allowed) {
      this.totalRateLimited++;
      if (rate.shouldDisconnect) {
        this.sendError(socket, 'RATE_LIMITED', 'Message flood detected; closing connection');
        socket.close(1008, 'Rate limit exceeded');
        return;
      }
      if (rate.shouldNotify) {
        this.sendError(socket, 'RATE_LIMITED', 'Too many messages; slow down');
      }
      return;
    }

    const parsed = parseC2SMessage(raw);
    if (!parsed.ok) {
      this.totalInvalidMessages++;
      this.sendError(socket, parsed.code, parsed.reason);
      return;
    }

    this.totalMessagesProcessed++;
    this.dispatch(conn, parsed.message, now);
  }

  onClose(socket: SocketHandle): void {
    const conn = this.connections.get(socket.id);
    if (!conn) return;
    this.connections.delete(socket.id);

    if (conn.roomCode && conn.playerId) {
      const room = this.rooms.get(conn.roomCode);
      room?.handleDisconnect(conn.playerId, socket.id);
    }
  }

  private dispatch(conn: ConnectionState, msg: C2SMessage, recvTs: number): void {
    switch (msg.type) {
      case 'CLOCK_PING': {
        const pong: S2CClockPong = {
          type: 'CLOCK_PONG',
          pingId: msg.pingId,
          clientSendTs: msg.clientSendTs,
          serverRecvTs: recvTs,
          serverSendTs: this.clock.now(),
          measuredHalfRttMs: Math.round(conn.verifiedHalfRttMs),
        };
        this.safeSend(conn.socket, JSON.stringify(pong));
        return;
      }

      case 'HEARTBEAT_PONG': {
        if (conn.pendingPingNonce !== null && msg.nonce === conn.pendingPingNonce) {
          const rttMs = Math.max(0, recvTs - conn.pendingPingSentTs);
          const halfRtt = rttMs / 2;
          conn.pendingPingNonce = null;
          conn.lastPongTs = recvTs;
          conn.verifiedHalfRttMs =
            conn.verifiedHalfRttMs === 0
              ? halfRtt
              : halfRtt < conn.verifiedHalfRttMs
                ? conn.verifiedHalfRttMs * 0.4 + halfRtt * 0.6
                : conn.verifiedHalfRttMs * 0.8 + halfRtt * 0.2;

          if (conn.roomCode && conn.playerId) {
            this.rooms.get(conn.roomCode)?.updatePlayerRtt(conn.playerId, halfRtt);
          }
        }
        return;
      }

      case 'CREATE_ROOM': {
        this.handleCreateRoom(conn, msg);
        return;
      }

      case 'JOIN_ROOM': {
        this.handleJoinRoom(conn, msg.roomCode, msg.playerName, msg.universityId);
        return;
      }

      case 'RECONNECT': {
        this.handleReconnect(conn, msg.roomCode, msg.sessionToken, msg.lastSeq);
        return;
      }

      case 'START_GAME': {
        if (!conn.roomCode || !conn.playerId) {
          this.sendError(conn.socket, 'NOT_IN_ROOM', 'Join a room first');
          return;
        }
        const room = this.rooms.get(conn.roomCode);
        if (!room) {
          this.sendError(conn.socket, 'ROOM_NOT_FOUND', 'Room no longer exists');
          return;
        }
        const res = room.startGame(conn.playerId);
        if (!res.ok) {
          this.sendError(conn.socket, res.code, res.message);
        }
        return;
      }

      case 'PLAY_AGAIN': {
        if (!conn.roomCode || !conn.playerId) {
          this.sendError(conn.socket, 'NOT_IN_ROOM', 'Join a room first');
          return;
        }
        const room = this.rooms.get(conn.roomCode);
        if (!room) {
          this.sendError(conn.socket, 'ROOM_NOT_FOUND', 'Room no longer exists');
          return;
        }
        const res = room.playAgain(conn.playerId);
        if (!res.ok) {
          this.sendError(conn.socket, res.code, res.message);
        }
        return;
      }

      case 'LEAVE_ROOM': {
        if (conn.roomCode && conn.playerId) {
          const room = this.rooms.get(conn.roomCode);
          room?.leavePlayer(conn.playerId);
          conn.roomCode = null;
          conn.playerId = null;
        }
        return;
      }

      case 'GAME_INPUT': {
        if (!conn.roomCode || !conn.playerId) {
          this.sendError(conn.socket, 'NOT_IN_ROOM', 'Not in a room');
          return;
        }
        const room = this.rooms.get(conn.roomCode);
        if (!room) {
          this.sendError(conn.socket, 'ROOM_NOT_FOUND', 'Room no longer exists');
          return;
        }
        room.handleGameInput(conn.playerId, msg);
        return;
      }
    }
  }

  private handleCreateRoom(
    conn: ConnectionState,
    msg: Extract<C2SMessage, { type: 'CREATE_ROOM' }>,
  ): void {
    // If already in a room, cleanly leave the previous room
    if (conn.roomCode && conn.playerId) {
      this.rooms.get(conn.roomCode)?.leavePlayer(conn.playerId);
      conn.roomCode = null;
      conn.playerId = null;
    }

    const requestedGameIds = msg.settings?.gameIds ?? this.defaultSettings.gameIds;
    const validGameIds = requestedGameIds.length > 0 ? requestedGameIds : this.registry.listIds();
    for (const gid of validGameIds) {
      if (!this.registry.has(gid)) {
        this.sendError(conn.socket, 'INVALID_GAME_ID', `Unknown gameId "${gid}"`);
        return;
      }
    }

    let code = generateRoomCode(6);
    while (this.rooms.has(code)) {
      code = generateRoomCode(6);
    }

    const settings: RoomSettings = {
      ...this.defaultSettings,
      maxPlayers: msg.settings?.maxPlayers ?? this.defaultSettings.maxPlayers,
      totalRounds: msg.settings?.totalRounds ?? this.defaultSettings.totalRounds,
      gameIds: validGameIds,
    };

    const room = new Room(
      code,
      settings,
      this.registry,
      this.clock,
      {
        onPlayerEvicted: (_roomCode, sessionToken) => {
          this.sessionIndex.delete(sessionToken);
        },
        onRoomEmpty: (roomCode) => {
          this.rooms.delete(roomCode);
        },
        onSessionSuperseded: (oldSocket) => {
          const oldConn = this.connections.get(oldSocket.id);
          if (oldConn) {
            oldConn.roomCode = null;
            oldConn.playerId = null;
          }
          this.sendError(oldSocket, 'SESSION_SUPERSEDED', 'Your session was opened in another tab or device');
          oldSocket.close(4001, 'Session superseded');
        },
        onUniversityPointsEarned: (universityId, points, playerId) => {
          let entry = this.universityTotals.get(universityId);
          if (!entry) {
            entry = { points: 0, roundsScored: 0, players: new Set() };
            this.universityTotals.set(universityId, entry);
          }
          entry.points += points;
          entry.roundsScored += 1;
          entry.players.add(playerId);
        },
      },
      {
        dataRevealLeadMs: this.dataRevealLeadMs,
        progressThrottleMs: this.progressThrottleMs,
        emptyRoomTtlMs: this.emptyRoomTtlMs,
      },
    );

    this.rooms.set(code, room);
    this.handleJoinRoom(conn, code, msg.playerName, msg.universityId);
  }

  private handleJoinRoom(
    conn: ConnectionState,
    roomCode: string,
    playerName: string,
    universityId?: string,
  ): void {
    const room = this.rooms.get(roomCode);
    if (!room) {
      this.sendError(conn.socket, 'ROOM_NOT_FOUND', `Room "${roomCode}" was not found`);
      return;
    }

    if (conn.roomCode && conn.playerId) {
      this.rooms.get(conn.roomCode)?.leavePlayer(conn.playerId);
      conn.roomCode = null;
      conn.playerId = null;
    }

    const sessionToken = generateSecureToken(24);
    const res = room.addPlayer(playerName, sessionToken, conn.socket, conn.verifiedHalfRttMs, universityId);
    if (!res.ok) {
      this.sendError(conn.socket, res.code, res.message);
      return;
    }

    conn.roomCode = roomCode;
    conn.playerId = res.player.id;
    this.sessionIndex.set(sessionToken, { roomCode, playerId: res.player.id });

    const joined: S2CJoined = {
      type: 'JOINED',
      roomCode,
      playerId: res.player.id,
      sessionToken,
      snapshot: res.snapshot,
    };
    this.safeSend(conn.socket, JSON.stringify(joined));
  }

  private handleReconnect(
    conn: ConnectionState,
    roomCode: string,
    sessionToken: string,
    lastSeq: number,
  ): void {
    const indexed = this.sessionIndex.get(sessionToken);
    if (!indexed || indexed.roomCode !== roomCode) {
      this.sendError(conn.socket, 'INVALID_SESSION', 'Session token is invalid or expired');
      return;
    }

    const room = this.rooms.get(roomCode);
    if (!room) {
      this.sessionIndex.delete(sessionToken);
      this.sendError(conn.socket, 'ROOM_NOT_FOUND', 'Room no longer exists');
      return;
    }

    const res = room.reconnectPlayer(sessionToken, conn.socket, lastSeq, conn.verifiedHalfRttMs);
    if (!res.ok) {
      this.sendError(conn.socket, res.code, res.message);
      return;
    }

    conn.roomCode = roomCode;
    conn.playerId = res.player.id;

    const ack: S2CReconnectAck = {
      type: 'RECONNECT_ACK',
      roomCode,
      playerId: res.player.id,
      currentSeq: room.eventLog.currentSeq,
      replayedEvents: res.replayedEvents,
      snapshot: res.snapshot,
      yourProgress: res.yourProgress,
    };
    this.safeSend(conn.socket, JSON.stringify(ack));
  }

  private runHeartbeatSweep(): void {
    const now = this.clock.now();
    for (const conn of this.connections.values()) {
      if (!conn.socket.isOpen) continue;
      if (now - conn.lastPongTs > this.heartbeatTimeoutMs) {
        conn.socket.close(1001, 'Heartbeat timeout');
        continue;
      }
      if (conn.pendingPingNonce === null) {
        this.sendHeartbeatPing(conn, now);
      }
    }
  }

  private sendHeartbeatPing(conn: ConnectionState, now: number): void {
    const nonce = this.nextPingNonce++;
    conn.pendingPingNonce = nonce;
    conn.pendingPingSentTs = now;
    const ping: S2CHeartbeatPing = {
      type: 'HEARTBEAT_PING',
      nonce,
      serverSendTs: now,
    };
    this.safeSend(conn.socket, JSON.stringify(ping));
  }

  private sendError(socket: SocketHandle, code: ErrorCode, message: string): void {
    const err: S2CError = { type: 'ERROR', code, message };
    this.safeSend(socket, JSON.stringify(err));
  }

  private safeSend(socket: SocketHandle, serialized: string): void {
    if (!socket.isOpen) return;
    try {
      socket.send(serialized);
    } catch {
      // Transport handles close
    }
  }

  getRoom(code: string): Room | undefined {
    return this.rooms.get(code.toUpperCase());
  }

  getUniversityLeaderboard(): UniversityStanding[] {
    return Array.from(this.universityTotals.entries())
      .map(([universityId, data]) => ({
        universityId,
        points: data.points,
        roundsScored: data.roundsScored,
        uniquePlayers: data.players.size,
      }))
      .sort((a, b) => b.points - a.points || b.roundsScored - a.roundsScored || a.universityId.localeCompare(b.universityId));
  }

  getMetrics(): EngineMetrics {
    let totalPlayers = 0;
    const roomsByPhase: Record<string, number> = {};
    for (const r of this.rooms.values()) {
      totalPlayers += r.playerCount;
      roomsByPhase[r.phase] = (roomsByPhase[r.phase] ?? 0) + 1;
    }
    return {
      activeRooms: this.rooms.size,
      activeConnections: this.connections.size,
      totalPlayers,
      totalMessagesProcessed: this.totalMessagesProcessed,
      totalRateLimited: this.totalRateLimited,
      totalInvalidMessages: this.totalInvalidMessages,
      roomsByPhase,
    };
  }

  shutdown(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const room of this.rooms.values()) {
      room.destroy();
    }
    this.rooms.clear();
    this.sessionIndex.clear();
    for (const conn of this.connections.values()) {
      try {
        conn.socket.close(1001, 'Server shutting down');
      } catch {
        // ignore
      }
    }
    this.connections.clear();
  }
}
