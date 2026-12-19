import type {
  ActiveRoundPublicState,
  C2SGameInput,
  ErrorCode,
  LeaderboardEntry,
  PlayerPublicInfo,
  PlayerStatus,
  RoomPhase,
  RoomSettings,
  RoomSnapshot,
  S2CInputAck,
  S2CInputRejected,
  S2CPersonalRoundResult,
  SequencedRoomEvent,
} from '@game-platform/protocol';
import { RoomEventLog } from './event-log.js';
import type { GameModule } from './game-module.js';
import type { GameRegistry } from './registry.js';
import {
  type Clock,
  type SocketHandle,
  generateShortId,
  generateUint32Seed,
} from './transport.js';

const AVATAR_COLORS = [
  '#E21B3C', // Kahoot Red
  '#1368CE', // Kahoot Blue
  '#D89E00', // Kahoot Gold
  '#26890C', // Kahoot Green
  '#7C3AED', // Violet
  '#0891B2', // Cyan
  '#EA580C', // Orange
  '#DB2777', // Pink
];

/** Maximum one-way latency compensation allowed (500ms RTT = 250ms one-way). */
export const MAX_LATENCY_COMPENSATION_MS = 250;
/** Small tolerance for clock-sync estimation jitter. */
export const JITTER_TOLERANCE_MS = 40;
/** Soft backpressure threshold (drop non-critical progress ticks above this). */
export const SOFT_BACKPRESSURE_BYTES = 256 * 1024;
/** Hard backpressure threshold (disconnect stalled consumer above this). */
export const HARD_BACKPRESSURE_BYTES = 512 * 1024;

export interface RoomPlayer {
  readonly id: string;
  readonly name: string;
  readonly avatarColor: string;
  readonly universityId?: string;
  readonly sessionToken: string;
  score: number;
  streak: number;
  status: PlayerStatus;
  socket: SocketHandle | null;
  verifiedHalfRttMs: number;
  disconnectedAt: number | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
}

interface ActiveRoundRuntime {
  roundIndex: number;
  gameId: string;
  gameName: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  module: GameModule<any, any>;
  seed: number;
  state: unknown;
  publicData: Record<string, unknown>;
  dataRevealed: boolean;
  startAtServerTs: number;
  endAtServerTs: number;
  closeAtServerTs: number;
  durationMs: number;
  progressByPlayer: Map<string, unknown>;
  completedPlayers: Set<string>;
  seenActionIds: Map<string, Set<string>>;
  dataTimer: ReturnType<typeof setTimeout> | null;
  startTimer: ReturnType<typeof setTimeout> | null;
  closeTimer: ReturnType<typeof setTimeout> | null;
  progressFlushTimer: ReturnType<typeof setTimeout> | null;
  progressDirty: boolean;
  lastProgressBroadcastTs: number;
}

export interface RoomEngineCallbacks {
  onPlayerEvicted(roomCode: string, sessionToken: string): void;
  onRoomEmpty(roomCode: string): void;
  onSessionSuperseded(oldSocket: SocketHandle): void;
  onUniversityPointsEarned?(universityId: string, points: number, playerId: string): void;
}

export class Room {
  readonly code: string;
  readonly settings: RoomSettings;
  readonly eventLog = new RoomEventLog(96);

  phase: RoomPhase = 'LOBBY';
  leaderId: string | null = null;
  readonly players = new Map<string, RoomPlayer>();
  private readonly tokenToPlayerId = new Map<string, string>();
  private roundPlan: string[] = [];
  private activeRound: ActiveRoundRuntime | null = null;
  private topLeaderboard: LeaderboardEntry[] = [];
  private nextRoundTimer: ReturnType<typeof setTimeout> | null = null;
  private emptyRoomTimer: ReturnType<typeof setTimeout> | null = null;
  private colorCursor = 0;

  readonly dataRevealLeadMs: number;
  readonly progressThrottleMs: number;
  readonly emptyRoomTtlMs: number;

  constructor(
    code: string,
    settings: RoomSettings,
    private readonly registry: GameRegistry,
    private readonly clock: Clock,
    private readonly callbacks: RoomEngineCallbacks,
    tuning?: {
      dataRevealLeadMs?: number;
      progressThrottleMs?: number;
      emptyRoomTtlMs?: number;
    },
  ) {
    this.code = code;
    this.settings = settings;
    this.dataRevealLeadMs = tuning?.dataRevealLeadMs ?? 450;
    this.progressThrottleMs = tuning?.progressThrottleMs ?? 150;
    this.emptyRoomTtlMs = tuning?.emptyRoomTtlMs ?? 30_000;
  }

  get playerCount(): number {
    return this.players.size;
  }

  get connectedCount(): number {
    let n = 0;
    for (const p of this.players.values()) {
      if (p.status === 'CONNECTED') n++;
    }
    return n;
  }

  addPlayer(
    name: string,
    sessionToken: string,
    socket: SocketHandle,
    verifiedHalfRttMs: number,
    universityId?: string,
  ): { ok: true; player: RoomPlayer; snapshot: RoomSnapshot } | { ok: false; code: ErrorCode; message: string } {
    if (this.phase !== 'LOBBY') {
      return { ok: false, code: 'GAME_ALREADY_STARTED', message: 'Game is already in progress' };
    }
    if (this.players.size >= this.settings.maxPlayers) {
      return { ok: false, code: 'ROOM_FULL', message: `Room reached capacity of ${this.settings.maxPlayers} players` };
    }

    this.cancelEmptyRoomTimer();

    const id = generateShortId('p');
    const avatarColor = AVATAR_COLORS[this.colorCursor++ % AVATAR_COLORS.length]!;
    const player: RoomPlayer = {
      id,
      name,
      avatarColor,
      ...(universityId ? { universityId } : {}),
      sessionToken,
      score: 0,
      streak: 0,
      status: 'CONNECTED',
      socket,
      verifiedHalfRttMs,
      disconnectedAt: null,
      reconnectTimer: null,
    };

    this.players.set(id, player);
    this.tokenToPlayerId.set(sessionToken, id);
    if (!this.leaderId) {
      this.leaderId = id;
    }

    // Emit PLAYER_JOINED to existing players (exclude newly joining player who gets full snapshot)
    const entry = this.eventLog.append(
      {
        type: 'PLAYER_JOINED',
        player: this.toPublicPlayer(player),
        playerCount: this.players.size,
        connectedCount: this.connectedCount,
      },
      this.clock.now(),
    );
    this.broadcastRaw(entry.serialized, id);

    return {
      ok: true,
      player,
      snapshot: this.buildSnapshot(id),
    };
  }

  reconnectPlayer(
    sessionToken: string,
    newSocket: SocketHandle,
    lastSeq: number,
    verifiedHalfRttMs: number,
  ):
    | {
        ok: true;
        player: RoomPlayer;
        replayedEvents: SequencedRoomEvent[];
        snapshot: RoomSnapshot;
        yourProgress?: Record<string, unknown>;
      }
    | { ok: false; code: ErrorCode; message: string } {
    const playerId = this.tokenToPlayerId.get(sessionToken);
    if (!playerId) {
      return { ok: false, code: 'INVALID_SESSION', message: 'Session not found or expired' };
    }
    const player = this.players.get(playerId);
    if (!player) {
      return { ok: false, code: 'INVALID_SESSION', message: 'Player no longer in room' };
    }

    this.cancelEmptyRoomTimer();
    if (player.reconnectTimer) {
      clearTimeout(player.reconnectTimer);
      player.reconnectTimer = null;
    }

    // If an older tab/socket is still attached, cleanly supersede it without creating a duplicate player
    const oldSocket = player.socket;
    if (oldSocket && oldSocket.id !== newSocket.id) {
      player.socket = null;
      this.callbacks.onSessionSuperseded(oldSocket);
    }

    const wasDisconnected = player.status === 'DISCONNECTED';
    player.socket = newSocket;
    player.status = 'CONNECTED';
    player.disconnectedAt = null;
    if (verifiedHalfRttMs > 0) {
      player.verifiedHalfRttMs = verifiedHalfRttMs;
    }

    // Collect missed events BEFORE broadcasting the reconnect status so client gets exact replay
    const { events: replayedEvents, gap } = this.eventLog.getSince(lastSeq);

    if (wasDisconnected) {
      const statusEntry = this.eventLog.append(
        {
          type: 'PLAYER_STATUS',
          playerId: player.id,
          status: 'CONNECTED',
          connectedCount: this.connectedCount,
        },
        this.clock.now(),
      );
      this.broadcastRaw(statusEntry.serialized, player.id);
    }

    // Ensure room has a connected leader
    if (!this.leaderId || this.players.get(this.leaderId)?.status !== 'CONNECTED') {
      this.electNextLeader();
    }

    const yourProgress = this.getPlayerRoundProgress(player.id);
    return {
      ok: true,
      player,
      replayedEvents: gap ? [] : replayedEvents,
      snapshot: this.buildSnapshot(player.id),
      yourProgress,
    };
  }

  handleDisconnect(playerId: string, socketId: string): void {
    const player = this.players.get(playerId);
    if (!player) return;
    // Ignore stale socket close after session takeover
    if (player.socket && player.socket.id !== socketId) return;

    player.socket = null;
    if (player.status === 'DISCONNECTED') return;

    player.status = 'DISCONNECTED';
    player.disconnectedAt = this.clock.now();

    const statusEntry = this.eventLog.append(
      {
        type: 'PLAYER_STATUS',
        playerId: player.id,
        status: 'DISCONNECTED',
        connectedCount: this.connectedCount,
      },
      this.clock.now(),
    );
    this.broadcastRaw(statusEntry.serialized);

    // Crucial: nobody's browser is the host. Transfer lobby leader immediately so game never stalls.
    if (this.leaderId === player.id) {
      this.electNextLeader();
    }

    // Preserve identity & score during reconnect grace window (>= 10s)
    player.reconnectTimer = setTimeout(() => {
      player.reconnectTimer = null;
      if (player.status === 'DISCONNECTED') {
        this.removePlayer(player.id, 'RECONNECT_TIMEOUT');
      }
    }, this.settings.reconnectGraceMs);

    if (this.connectedCount === 0) {
      this.scheduleEmptyRoomCleanup();
    }
  }

  leavePlayer(playerId: string): void {
    this.removePlayer(playerId, 'LEFT');
  }

  private removePlayer(playerId: string, reason: 'LEFT' | 'RECONNECT_TIMEOUT'): void {
    const player = this.players.get(playerId);
    if (!player) return;

    if (player.reconnectTimer) {
      clearTimeout(player.reconnectTimer);
      player.reconnectTimer = null;
    }

    this.players.delete(playerId);
    this.tokenToPlayerId.delete(player.sessionToken);
    this.callbacks.onPlayerEvicted(this.code, player.sessionToken);

    const entry = this.eventLog.append(
      {
        type: 'PLAYER_REMOVED',
        playerId,
        reason,
        playerCount: this.players.size,
        connectedCount: this.connectedCount,
      },
      this.clock.now(),
    );
    this.broadcastRaw(entry.serialized);

    if (this.leaderId === playerId) {
      this.electNextLeader();
    }

    if (this.players.size === 0 || this.connectedCount === 0) {
      this.scheduleEmptyRoomCleanup();
    }
  }

  private electNextLeader(): void {
    let nextLeader: string | null = null;
    for (const p of this.players.values()) {
      if (p.status === 'CONNECTED') {
        nextLeader = p.id;
        break;
      }
    }
    if (!nextLeader && this.players.size > 0) {
      nextLeader = this.players.keys().next().value ?? null;
    }
    if (nextLeader !== this.leaderId) {
      this.leaderId = nextLeader;
      if (nextLeader) {
        const entry = this.eventLog.append(
          { type: 'LEADER_CHANGED', leaderId: nextLeader },
          this.clock.now(),
        );
        this.broadcastRaw(entry.serialized);
      }
    }
  }

  startGame(requesterId: string): { ok: true } | { ok: false; code: ErrorCode; message: string } {
    if (this.phase !== 'LOBBY') {
      return { ok: false, code: 'GAME_ALREADY_STARTED', message: 'Game has already started' };
    }
    if (this.leaderId && requesterId !== this.leaderId) {
      return { ok: false, code: 'NOT_LEADER', message: 'Only the room leader can start the game' };
    }
    if (this.connectedCount < 1) {
      return { ok: false, code: 'NOT_ENOUGH_PLAYERS', message: 'Need at least 1 connected player to start' };
    }

    // Build authoritative round playlist privately on server (never revealed ahead of time!)
    this.roundPlan = [];
    const pool = this.settings.gameIds;
    for (let i = 0; i < this.settings.totalRounds; i++) {
      this.roundPlan.push(pool[i % pool.length]!);
    }

    this.launchRound(0);
    return { ok: true };
  }

  playAgain(requesterId: string): { ok: true } | { ok: false; code: ErrorCode; message: string } {
    if (this.phase !== 'PODIUM') {
      return { ok: false, code: 'INVALID_MESSAGE', message: 'Can only restart after podium' };
    }
    if (this.leaderId && requesterId !== this.leaderId) {
      return { ok: false, code: 'NOT_LEADER', message: 'Only the room leader can reset the room' };
    }

    this.clearRoundTimers();
    this.activeRound = null;
    this.topLeaderboard = [];
    this.phase = 'LOBBY';

    for (const p of this.players.values()) {
      p.score = 0;
      p.streak = 0;
    }

    const entry = this.eventLog.append(
      {
        type: 'ROOM_RESET',
        players: this.getPublicPlayersList(),
      },
      this.clock.now(),
    );
    this.broadcastRaw(entry.serialized);
    return { ok: true };
  }

  private launchRound(roundIndex: number): void {
    this.clearRoundTimers();

    const gameId = this.roundPlan[roundIndex]!;
    const module = this.registry.get(gameId);
    if (!module) {
      throw new Error(`Unknown game module "${gameId}" in round plan`);
    }

    const now = this.clock.now();
    const seed = generateUint32Seed();
    const state = module.createRoundState(seed, roundIndex);
    const publicData = module.getPublicData(state);
    const durationMs = module.metadata.defaultDurationMs;

    const startAtServerTs = now + this.settings.prepareLeadMs;
    const endAtServerTs = startAtServerTs + durationMs;
    const closeAtServerTs = endAtServerTs + this.settings.networkGraceMs;

    const progressByPlayer = new Map<string, unknown>();
    const seenActionIds = new Map<string, Set<string>>();
    for (const p of this.players.values()) {
      progressByPlayer.set(p.id, module.createPlayerProgress(state));
      seenActionIds.set(p.id, new Set());
    }

    this.phase = 'COUNTDOWN';
    this.activeRound = {
      roundIndex,
      gameId,
      gameName: module.metadata.name,
      module,
      seed,
      state,
      publicData,
      dataRevealed: false,
      startAtServerTs,
      endAtServerTs,
      closeAtServerTs,
      durationMs,
      progressByPlayer,
      completedPlayers: new Set(),
      seenActionIds,
      dataTimer: null,
      startTimer: null,
      closeTimer: null,
      progressFlushTimer: null,
      progressDirty: false,
      lastProgressBroadcastTs: 0,
    };

    // Stage 1: ROUND_PREPARE (synchronized countdown + game type ONLY — no puzzle seed yet!)
    const prepareEntry = this.eventLog.append(
      {
        type: 'ROUND_PREPARE',
        roundIndex,
        totalRounds: this.roundPlan.length,
        gameId,
        gameName: module.metadata.name,
        startAtServerTs,
        endAtServerTs,
        closeAtServerTs,
        durationMs,
      },
      now,
    );
    this.broadcastRaw(prepareEntry.serialized);

    // Stage 2: ROUND_DATA revealed shortly before start (enough for 400ms RTT, prevents early peeking)
    const revealDelay = Math.max(0, this.settings.prepareLeadMs - this.dataRevealLeadMs);
    if (revealDelay === 0) {
      this.revealRoundData();
    } else {
      this.activeRound.dataTimer = setTimeout(() => {
        this.revealRoundData();
      }, revealDelay);
    }

    // Stage 3: Transition to PLAYING at exact startAtServerTs
    const startDelay = Math.max(0, startAtServerTs - this.clock.now());
    this.activeRound.startTimer = setTimeout(() => {
      if (this.activeRound && this.activeRound.roundIndex === roundIndex) {
        if (!this.activeRound.dataRevealed) {
          this.revealRoundData();
        }
        this.phase = 'PLAYING';
      }
    }, startDelay);

    // Stage 4: Hard close at closeAtServerTs (endAtServerTs + networkGraceMs)
    const closeDelay = Math.max(10, closeAtServerTs - this.clock.now());
    this.activeRound.closeTimer = setTimeout(() => {
      this.closeActiveRound();
    }, closeDelay);
  }

  private revealRoundData(): void {
    const round = this.activeRound;
    if (!round || round.dataRevealed) return;
    round.dataRevealed = true;

    const dataEntry = this.eventLog.append(
      {
        type: 'ROUND_DATA',
        roundIndex: round.roundIndex,
        gameId: round.gameId,
        seed: round.seed,
        publicData: round.publicData,
      },
      this.clock.now(),
    );
    this.broadcastRaw(dataEntry.serialized);
  }

  handleGameInput(playerId: string, msg: C2SGameInput): void {
    const player = this.players.get(playerId);
    if (!player) return;

    const serverRecvTs = this.clock.now();
    const round = this.activeRound;

    if (!round || msg.roundIndex !== round.roundIndex) {
      this.sendInputRejected(player, msg.roundIndex, msg.actionId, 'ROUND_CLOSED', 'Round is not active or has already closed');
      return;
    }

    if (this.phase === 'COUNTDOWN' && serverRecvTs < round.startAtServerTs - JITTER_TOLERANCE_MS) {
      this.sendInputRejected(player, msg.roundIndex, msg.actionId, 'ROUND_NOT_STARTED', 'Round has not started yet');
      return;
    }

    // Hard server-side cutoff: once the round is closed, all answers are strictly refused
    if (
      (this.phase !== 'PLAYING' && !(this.phase === 'COUNTDOWN' && serverRecvTs >= round.startAtServerTs - JITTER_TOLERANCE_MS)) ||
      serverRecvTs > round.closeAtServerTs
    ) {
      this.sendInputRejected(player, msg.roundIndex, msg.actionId, 'ROUND_CLOSED', 'Round has already closed');
      return;
    }

    // Fair latency-compensated action timestamp (never blindly trusts client clock!)
    const oneWayEst = Math.min(Math.max(0, player.verifiedHalfRttMs), MAX_LATENCY_COMPENSATION_MS);
    const earliestPlausibleTs = serverRecvTs - oneWayEst - JITTER_TOLERANCE_MS;
    let effectiveActionTs = Math.max(earliestPlausibleTs, Math.min(msg.clientActionServerTs, serverRecvTs));

    if (effectiveActionTs < round.startAtServerTs) {
      effectiveActionTs = round.startAtServerTs;
    }

    // If the player actually acted AFTER the playable clock expired, refuse as LATE_SUBMISSION
    if (effectiveActionTs > round.endAtServerTs) {
      this.sendInputRejected(player, msg.roundIndex, msg.actionId, 'LATE_SUBMISSION', 'Action occurred after round timer ended');
      return;
    }

    // Idempotency / duplicate action guard
    let seen = round.seenActionIds.get(playerId);
    if (!seen) {
      seen = new Set();
      round.seenActionIds.set(playerId, seen);
    }
    if (seen.has(msg.actionId)) {
      this.sendInputRejected(player, msg.roundIndex, msg.actionId, 'DUPLICATE_ACTION', 'Duplicate actionId ignored');
      return;
    }

    let progress = round.progressByPlayer.get(playerId);
    if (!progress) {
      progress = round.module.createPlayerProgress(round.state);
      round.progressByPlayer.set(playerId, progress);
    }

    const reactionMs = Math.max(0, Math.round(effectiveActionTs - round.startAtServerTs));
    const result = round.module.handleInput({
      state: round.state,
      progress,
      playerId,
      actionId: msg.actionId,
      payload: msg.payload,
      effectiveActionTs,
      reactionMs,
      durationMs: round.durationMs,
    });

    if (!result.accepted) {
      this.sendInputRejected(player, msg.roundIndex, msg.actionId, result.code, result.message);
      return;
    }

    // Record actionId only for accepted actions (bounded to 64 per player per round)
    if (seen.size < 64) {
      seen.add(msg.actionId);
    }

    const ack: S2CInputAck = {
      type: 'INPUT_ACK',
      roundIndex: round.roundIndex,
      actionId: msg.actionId,
      accepted: true,
      effectiveActionTs: Math.round(effectiveActionTs),
      reactionMs,
      feedback: result.feedback,
    };
    this.sendUnicast(player, JSON.stringify(ack));

    if (result.completed && !round.completedPlayers.has(playerId)) {
      round.completedPlayers.add(playerId);
      this.scheduleProgressBroadcast(round);

      // If every connected player has completed the round, wrap up shortly after a brief grace
      if (this.allConnectedCompleted(round)) {
        const fastCloseMs = Math.min(250, Math.max(0, round.closeAtServerTs - this.clock.now()));
        if (round.closeTimer) {
          clearTimeout(round.closeTimer);
        }
        round.closeTimer = setTimeout(() => {
          this.closeActiveRound();
        }, fastCloseMs);
      }
    }
  }

  private allConnectedCompleted(round: ActiveRoundRuntime): boolean {
    let connected = 0;
    for (const p of this.players.values()) {
      if (p.status === 'CONNECTED') {
        connected++;
        if (!round.completedPlayers.has(p.id)) {
          return false;
        }
      }
    }
    return connected > 0;
  }

  private scheduleProgressBroadcast(round: ActiveRoundRuntime): void {
    const now = this.clock.now();
    const elapsed = now - round.lastProgressBroadcastTs;
    if (elapsed >= this.progressThrottleMs) {
      this.flushProgressBroadcast(round);
      return;
    }
    if (!round.progressDirty) {
      round.progressDirty = true;
      round.progressFlushTimer = setTimeout(() => {
        if (this.activeRound === round && this.phase === 'PLAYING') {
          this.flushProgressBroadcast(round);
        }
      }, this.progressThrottleMs - elapsed);
    }
  }

  private flushProgressBroadcast(round: ActiveRoundRuntime): void {
    round.progressDirty = false;
    if (round.progressFlushTimer) {
      clearTimeout(round.progressFlushTimer);
      round.progressFlushTimer = null;
    }
    const now = this.clock.now();
    round.lastProgressBroadcastTs = now;
    const entry = this.eventLog.append(
      {
        type: 'ROUND_PROGRESS',
        roundIndex: round.roundIndex,
        completedCount: round.completedPlayers.size,
        totalPlayers: this.players.size,
      },
      now,
    );
    this.broadcastRaw(entry.serialized, undefined, true);
  }

  private closeActiveRound(): void {
    const round = this.activeRound;
    if (!round) return;

    this.clearRoundTimers();
    this.phase = 'ROUND_RESULTS';
    const now = this.clock.now();

    // Authoritatively score every player
    const roundScores = new Map<string, { points: number; correct: boolean; details: Record<string, unknown> }>();

    for (const player of this.players.values()) {
      const progress = round.progressByPlayer.get(player.id) ?? round.module.createPlayerProgress(round.state);
      const scored = round.module.scorePlayer(round.state, progress, round.durationMs);
      if (scored.correct) {
        player.streak += 1;
      } else {
        player.streak = 0;
      }
      // Small streak bonus (+50 per consecutive correct round, capped at +200)
      const streakBonus = scored.correct && player.streak > 1 ? Math.min(200, (player.streak - 1) * 50) : 0;
      const totalRoundPoints = scored.points + streakBonus;
      player.score += totalRoundPoints;
      if (player.universityId && totalRoundPoints > 0) {
        this.callbacks.onUniversityPointsEarned?.(player.universityId, totalRoundPoints, player.id);
      }
      roundScores.set(player.id, {
        points: totalRoundPoints,
        correct: scored.correct,
        details: { ...scored.details, streakBonus },
      });
    }

    // Sort leaderboard descending by score, then streak, then id for deterministic ranking
    const ranked = Array.from(this.players.values()).sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.streak !== a.streak) return b.streak - a.streak;
      return a.id.localeCompare(b.id);
    });

    const rankByPlayer = new Map<string, number>();
    const fullLeaderboard: LeaderboardEntry[] = ranked.map((p, idx) => {
      const rank = idx + 1;
      rankByPlayer.set(p.id, rank);
      const rs = roundScores.get(p.id);
      return {
        playerId: p.id,
        name: p.name,
        avatarColor: p.avatarColor,
        ...(p.universityId ? { universityId: p.universityId } : {}),
        score: p.score,
        roundPoints: rs?.points ?? 0,
        streak: p.streak,
        rank,
        status: p.status,
      };
    });

    // Keep broadcast O(1) payload size for 100+ player rooms: broadcast Top 10, unicast personal rank!
    this.topLeaderboard = fullLeaderboard.slice(0, 10);

    const hasNextRound = round.roundIndex + 1 < this.roundPlan.length;
    const nextRoundAtServerTs = hasNextRound ? now + this.settings.resultsDurationMs : null;

    const resultsEntry = this.eventLog.append(
      {
        type: 'ROUND_RESULTS',
        roundIndex: round.roundIndex,
        gameId: round.gameId,
        reveal: round.module.getRevealData(round.state),
        topLeaderboard: this.topLeaderboard,
        totalPlayers: this.players.size,
        nextRoundAtServerTs,
      },
      now,
    );
    this.broadcastRaw(resultsEntry.serialized);

    // Send personalized rank & breakdown unicast to each connected player
    for (const player of this.players.values()) {
      if (player.status !== 'CONNECTED' || !player.socket?.isOpen) continue;
      const rs = roundScores.get(player.id);
      const personal: S2CPersonalRoundResult = {
        type: 'PERSONAL_ROUND_RESULT',
        roundIndex: round.roundIndex,
        playerId: player.id,
        rank: rankByPlayer.get(player.id) ?? this.players.size,
        totalPlayers: this.players.size,
        roundPoints: rs?.points ?? 0,
        totalScore: player.score,
        streak: player.streak,
        details: rs?.details ?? {},
      };
      this.sendUnicast(player, JSON.stringify(personal));
    }

    // Free per-round memory immediately
    round.progressByPlayer.clear();
    round.seenActionIds.clear();
    round.completedPlayers.clear();
    this.activeRound = null;

    this.nextRoundTimer = setTimeout(() => {
      this.nextRoundTimer = null;
      if (hasNextRound) {
        this.launchRound(round.roundIndex + 1);
      } else {
        this.finishGamePodium();
      }
    }, this.settings.resultsDurationMs);
  }

  private finishGamePodium(): void {
    this.phase = 'PODIUM';
    const podium = this.topLeaderboard.slice(0, 3);
    const entry = this.eventLog.append(
      {
        type: 'PODIUM',
        podium,
        topLeaderboard: this.topLeaderboard,
        totalPlayers: this.players.size,
      },
      this.clock.now(),
    );
    this.broadcastRaw(entry.serialized);
  }

  updatePlayerRtt(playerId: string, halfRttMs: number): void {
    const player = this.players.get(playerId);
    if (!player) return;
    // Exponential moving average favoring lower RTT samples to filter transient spikes
    if (player.verifiedHalfRttMs === 0) {
      player.verifiedHalfRttMs = halfRttMs;
    } else if (halfRttMs < player.verifiedHalfRttMs) {
      player.verifiedHalfRttMs = player.verifiedHalfRttMs * 0.4 + halfRttMs * 0.6;
    } else {
      player.verifiedHalfRttMs = player.verifiedHalfRttMs * 0.8 + halfRttMs * 0.2;
    }
  }

  private getPlayerRoundProgress(playerId: string): Record<string, unknown> | undefined {
    const round = this.activeRound;
    if (!round) return undefined;
    const progress = round.progressByPlayer.get(playerId);
    if (!progress) return undefined;
    return round.module.getPublicPlayerProgress(progress);
  }

  buildSnapshot(forPlayerId?: string): RoomSnapshot {
    let activeRoundPublic: ActiveRoundPublicState | null = null;
    if (this.activeRound) {
      activeRoundPublic = {
        roundIndex: this.activeRound.roundIndex,
        totalRounds: this.roundPlan.length,
        gameId: this.activeRound.gameId,
        gameName: this.activeRound.gameName,
        startAtServerTs: this.activeRound.startAtServerTs,
        endAtServerTs: this.activeRound.endAtServerTs,
        closeAtServerTs: this.activeRound.closeAtServerTs,
        durationMs: this.activeRound.durationMs,
        ...(this.activeRound.dataRevealed
          ? { seed: this.activeRound.seed, publicData: this.activeRound.publicData }
          : {}),
      };
    }

    return {
      roomCode: this.code,
      phase: this.phase,
      seq: this.eventLog.currentSeq,
      serverNow: this.clock.now(),
      settings: this.settings,
      playerCount: this.players.size,
      connectedCount: this.connectedCount,
      players: this.getPublicPlayersList(),
      activeRound: activeRoundPublic,
      topLeaderboard: this.topLeaderboard,
      ...(forPlayerId ? { yourProgress: this.getPlayerRoundProgress(forPlayerId) } : {}),
    };
  }

  private getPublicPlayersList(): PlayerPublicInfo[] {
    const list: PlayerPublicInfo[] = [];
    for (const p of this.players.values()) {
      list.push(this.toPublicPlayer(p));
    }
    return list;
  }

  private toPublicPlayer(p: RoomPlayer): PlayerPublicInfo {
    return {
      id: p.id,
      name: p.name,
      avatarColor: p.avatarColor,
      ...(p.universityId ? { universityId: p.universityId } : {}),
      score: p.score,
      streak: p.streak,
      status: p.status,
      isLeader: p.id === this.leaderId,
    };
  }

  private sendInputRejected(
    player: RoomPlayer,
    roundIndex: number,
    actionId: string,
    code: ErrorCode,
    message: string,
  ): void {
    const msg: S2CInputRejected = {
      type: 'INPUT_REJECTED',
      roundIndex,
      actionId,
      code,
      message,
    };
    this.sendUnicast(player, JSON.stringify(msg));
  }

  private sendUnicast(player: RoomPlayer, serialized: string): void {
    const sock = player.socket;
    if (!sock || !sock.isOpen) return;
    if (sock.bufferedAmount > HARD_BACKPRESSURE_BYTES) {
      sock.close(1008, 'Slow consumer backpressure exceeded');
      return;
    }
    try {
      sock.send(serialized);
    } catch {
      // Transport will trigger onClose
    }
  }

  private broadcastRaw(serialized: string, excludePlayerId?: string, droppable = false): void {
    for (const player of this.players.values()) {
      if (excludePlayerId && player.id === excludePlayerId) continue;
      const sock = player.socket;
      if (!sock || !sock.isOpen) continue;

      const buffered = sock.bufferedAmount;
      if (buffered > HARD_BACKPRESSURE_BYTES) {
        sock.close(1008, 'Slow consumer backpressure exceeded');
        continue;
      }
      if (droppable && buffered > SOFT_BACKPRESSURE_BYTES) {
        continue;
      }

      try {
        sock.send(serialized);
      } catch {
        // Socket error will be handled via onClose
      }
    }
  }

  private scheduleEmptyRoomCleanup(): void {
    if (this.emptyRoomTimer) return;
    this.emptyRoomTimer = setTimeout(() => {
      this.emptyRoomTimer = null;
      if (this.connectedCount === 0) {
        this.destroy();
        this.callbacks.onRoomEmpty(this.code);
      }
    }, this.emptyRoomTtlMs);
  }

  private cancelEmptyRoomTimer(): void {
    if (this.emptyRoomTimer) {
      clearTimeout(this.emptyRoomTimer);
      this.emptyRoomTimer = null;
    }
  }

  private clearRoundTimers(): void {
    if (this.nextRoundTimer) {
      clearTimeout(this.nextRoundTimer);
      this.nextRoundTimer = null;
    }
    const r = this.activeRound;
    if (!r) return;
    if (r.dataTimer) clearTimeout(r.dataTimer);
    if (r.startTimer) clearTimeout(r.startTimer);
    if (r.closeTimer) clearTimeout(r.closeTimer);
    if (r.progressFlushTimer) clearTimeout(r.progressFlushTimer);
    r.dataTimer = null;
    r.startTimer = null;
    r.closeTimer = null;
    r.progressFlushTimer = null;
  }

  destroy(): void {
    this.clearRoundTimers();
    this.cancelEmptyRoomTimer();
    for (const p of this.players.values()) {
      if (p.reconnectTimer) {
        clearTimeout(p.reconnectTimer);
        p.reconnectTimer = null;
      }
    }
    this.players.clear();
    this.tokenToPlayerId.clear();
    this.activeRound = null;
  }
}
