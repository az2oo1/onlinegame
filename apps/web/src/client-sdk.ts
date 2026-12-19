import type {
  ActiveRoundPublicState,
  C2SMessage,
  GameMetadata,
  LeaderboardEntry,
  PlayerPublicInfo,
  RoomPhase,
  RoomSettings,
  RoomSnapshot,
  S2CInputAck,
  S2CInputRejected,
  S2CMessage,
  S2CPersonalRoundResult,
  S2CRoundResults,
  SequencedRoomEvent,
} from '@game-platform/protocol';
import { type ClockSyncStats, ClockSynchronizer } from './clock-sync.js';

export type ConnectionStatus = 'CONNECTING' | 'CONNECTED' | 'RECONNECTING' | 'DISCONNECTED' | 'SUPERSEDED';

export type UpdateKind = 'full' | 'telemetry' | 'progress' | 'input' | 'toast';

export interface StoredSession {
  roomCode: string;
  playerId: string;
  sessionToken: string;
  lastSeq: number;
  playerName: string;
}

export interface TimeStopperChoice {
  targetMs: number;
  reactionMs: number;
  signedDeltaMs: number;
  absErrorMs: number;
}

export interface ClientState {
  connectionStatus: ConnectionStatus;
  availableGames: GameMetadata[];
  clock: ClockSyncStats;
  simulatedLagMs: number;
  roomCode: string | null;
  playerId: string | null;
  sessionToken: string | null;
  lastSeq: number;
  phase: RoomPhase | null;
  settings: RoomSettings | null;
  players: PlayerPublicInfo[];
  playerCount: number;
  connectedCount: number;
  activeRound: ActiveRoundPublicState | null;
  completedCount: number;
  lastRoundResults: S2CRoundResults | null;
  personalResult: S2CPersonalRoundResult | null;
  podium: LeaderboardEntry[];
  topLeaderboard: LeaderboardEntry[];
  /** Game-specific local mirrored progress (restored on reconnect) */
  stayAwakeChoice: { optionIndex: number; reactionMs: number } | null;
  timeStopperChoice: TimeStopperChoice | null;
  closeTabsClosed: number[];
  closeTabsWrong: number[];
  closeTabsCompleted: boolean;
  lastInputAck: S2CInputAck | null;
  lastInputError: S2CInputRejected | null;
  toast: { kind: 'info' | 'warn' | 'error' | 'success'; text: string } | null;
  replayedOnReconnect: number;
}

const SESSION_KEY = 'pulsearena_session_v1';

export class GameClient {
  readonly clockSync = new ClockSynchronizer();
  state: ClientState = {
    connectionStatus: 'CONNECTING',
    availableGames: [],
    clock: this.clockSync.getStats(),
    simulatedLagMs: 0,
    roomCode: null,
    playerId: null,
    sessionToken: null,
    lastSeq: 0,
    phase: null,
    settings: null,
    players: [],
    playerCount: 0,
    connectedCount: 0,
    activeRound: null,
    completedCount: 0,
    lastRoundResults: null,
    personalResult: null,
    podium: [],
    topLeaderboard: [],
    stayAwakeChoice: null,
    timeStopperChoice: null,
    closeTabsClosed: [],
    closeTabsWrong: [],
    closeTabsCompleted: false,
    lastInputAck: null,
    lastInputError: null,
    toast: null,
    replayedOnReconnect: 0,
  };

  private ws: WebSocket | null = null;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private clockSyncTimer: ReturnType<typeof setInterval> | null = null;
  private pingIdCounter = 1;
  private actionCounter = 1;
  private manualOfflineUntil = 0;
  private listeners = new Set<(kind: UpdateKind) => void>();

  constructor(private readonly wsUrl: string) {
    this.restoreStoredSession();
  }

  subscribe(listener: (kind: UpdateKind) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(kind: UpdateKind = 'full'): void {
    for (const fn of this.listeners) fn(kind);
  }

  setSimulatedLag(ms: number): void {
    this.state.simulatedLagMs = Math.max(0, Math.min(800, ms));
    this.emit('telemetry');
    this.runClockSyncBurst();
  }

  /** Chaos test helper: simulate sudden Wi-Fi drop for `durationMs` then auto-reconnect. */
  simulateNetworkDrop(durationMs = 3000): void {
    this.manualOfflineUntil = Date.now() + durationMs;
    this.setToast('warn', `محاكاة انقطاع الاتصال لمدة ${(durationMs / 1000).toFixed(0)} ثوانٍ`);
    this.ws?.close(4000, 'Simulated network drop');
    this.state.connectionStatus = 'RECONNECTING';
    this.emit('telemetry');

    setTimeout(() => {
      this.manualOfflineUntil = 0;
      this.connect();
    }, durationMs);
  }

  connect(): void {
    if (Date.now() < this.manualOfflineUntil) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    this.state.connectionStatus = this.state.roomCode ? 'RECONNECTING' : 'CONNECTING';
    this.emit('telemetry');

    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.reconnectAttempt = 0;
      this.state.connectionStatus = 'CONNECTED';
      this.emit('telemetry');

      this.runClockSyncBurst();
      if (this.clockSyncTimer) clearInterval(this.clockSyncTimer);
      this.clockSyncTimer = setInterval(() => this.sendClockPing(), 10_000);

      if (this.state.roomCode && this.state.sessionToken) {
        this.send({
          type: 'RECONNECT',
          roomCode: this.state.roomCode,
          sessionToken: this.state.sessionToken,
          lastSeq: this.state.lastSeq,
        });
      }
    };

    ws.onmessage = (ev) => {
      if (this.ws !== ws || typeof ev.data !== 'string') return;
      const delay = Math.round(this.state.simulatedLagMs / 2);
      const raw = ev.data;
      if (delay > 0) {
        setTimeout(() => this.handleIncoming(raw), delay);
      } else {
        this.handleIncoming(raw);
      }
    };

    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.clockSyncTimer) {
        clearInterval(this.clockSyncTimer);
        this.clockSyncTimer = null;
      }

      if (ev.code === 4001) {
        this.state.connectionStatus = 'SUPERSEDED';
        this.setToast('warn', 'تم فتح جلستك من تبويب أو جهاز آخر');
        this.emit('telemetry');
        return;
      }

      if (Date.now() < this.manualOfflineUntil) {
        this.state.connectionStatus = 'RECONNECTING';
        this.emit('telemetry');
        return;
      }

      this.scheduleReconnect();
    };

    ws.onerror = () => {
      // onclose handles backoff
    };
  }

  private scheduleReconnect(): void {
    this.state.connectionStatus = 'RECONNECTING';
    this.emit('telemetry');

    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const base = Math.min(3000, 250 * 2 ** this.reconnectAttempt);
    const jitter = Math.round(Math.random() * 150);
    this.reconnectAttempt++;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, base + jitter);
  }

  private runClockSyncBurst(): void {
    for (let i = 0; i < 5; i++) {
      setTimeout(() => this.sendClockPing(), i * 110);
    }
  }

  private sendClockPing(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.send({
      type: 'CLOCK_PING',
      pingId: this.pingIdCounter++,
      clientSendTs: this.clockSync.localNow(),
    });
  }

  send(msg: C2SMessage): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const raw = JSON.stringify(msg);
    const delay = Math.round(this.state.simulatedLagMs / 2);
    if (delay > 0) {
      const targetWs = this.ws;
      setTimeout(() => {
        if (targetWs.readyState === WebSocket.OPEN) {
          targetWs.send(raw);
        }
      }, delay);
    } else {
      this.ws.send(raw);
    }
  }

  createRoom(
    playerName: string,
    settings: { maxPlayers: number; totalRounds: number; gameIds: string[] },
    universityId?: string,
  ): void {
    this.send({ type: 'CREATE_ROOM', playerName, ...(universityId ? { universityId } : {}), settings });
  }

  joinRoom(roomCode: string, playerName: string, universityId?: string): void {
    this.send({
      type: 'JOIN_ROOM',
      roomCode: roomCode.trim().toUpperCase(),
      playerName,
      ...(universityId ? { universityId } : {}),
    });
  }

  startGame(): void {
    this.send({ type: 'START_GAME' });
  }

  playAgain(): void {
    this.send({ type: 'PLAY_AGAIN' });
  }

  leaveRoom(): void {
    this.send({ type: 'LEAVE_ROOM' });
    this.clearRoomState();
    this.emit('full');
  }

  submitGameInput(payload: Record<string, unknown>): void {
    const round = this.state.activeRound;
    if (!round) return;
    const actionId = `a_${this.state.playerId ?? 'p'}_${round.roundIndex}_${this.actionCounter++}`;
    this.send({
      type: 'GAME_INPUT',
      roundIndex: round.roundIndex,
      actionId,
      clientActionServerTs: this.clockSync.serverNow(),
      payload,
    });
  }

  private handleIncoming(raw: string): void {
    let msg: S2CMessage;
    try {
      msg = JSON.parse(raw) as S2CMessage;
    } catch {
      return;
    }

    switch (msg.type) {
      case 'WELCOME':
        this.state.availableGames = msg.availableGames;
        this.emit(this.state.roomCode ? 'telemetry' : 'full');
        return;

      case 'CLOCK_PONG': {
        const t4 = this.clockSync.localNow();
        this.state.clock = this.clockSync.recordPong(
          msg.clientSendTs,
          msg.serverRecvTs,
          msg.serverSendTs,
          t4,
        );
        this.emit('telemetry');
        return;
      }

      case 'HEARTBEAT_PING':
        this.send({ type: 'HEARTBEAT_PONG', nonce: msg.nonce });
        return;

      case 'JOINED':
        this.state.roomCode = msg.roomCode;
        this.state.playerId = msg.playerId;
        this.state.sessionToken = msg.sessionToken;
        this.applySnapshot(msg.snapshot);
        this.persistSession();
        this.setToast('success', `تم الدخول إلى الغرفة ${msg.roomCode}`);
        this.emit('full');
        return;

      case 'RECONNECT_ACK':
        this.state.roomCode = msg.roomCode;
        this.state.playerId = msg.playerId;
        this.state.replayedOnReconnect = msg.replayedEvents.length;
        this.applySnapshot(msg.snapshot, msg.yourProgress);
        for (const ev of msg.replayedEvents) {
          this.applySequencedEvent(ev);
        }
        this.state.lastSeq = Math.max(this.state.lastSeq, msg.currentSeq);
        this.persistSession();
        this.setToast(
          'success',
          `عادت الجلسة بنجاح (استرجاع ${msg.replayedEvents.length} من الأحداث الفائتة)`,
        );
        this.emit('full');
        return;

      case 'INPUT_ACK':
        this.state.lastInputAck = msg;
        this.state.lastInputError = null;
        if (this.state.activeRound?.gameId === 'stay-awake' && typeof msg.feedback?.chosenIndex === 'number') {
          this.state.stayAwakeChoice = {
            optionIndex: msg.feedback.chosenIndex,
            reactionMs: msg.reactionMs,
          };
        }
        if (
          this.state.activeRound?.gameId === 'time-stopper' &&
          typeof msg.feedback?.signedDeltaMs === 'number' &&
          typeof msg.feedback?.absErrorMs === 'number'
        ) {
          this.state.timeStopperChoice = {
            targetMs: Number(msg.feedback.targetMs ?? this.state.activeRound.publicData?.targetMs ?? 5000),
            reactionMs: msg.reactionMs,
            signedDeltaMs: msg.feedback.signedDeltaMs,
            absErrorMs: msg.feedback.absErrorMs,
          };
        }
        if (this.state.activeRound?.gameId === 'close-tabs' && typeof msg.feedback?.tabId === 'number') {
          const tabId = msg.feedback.tabId;
          if (msg.feedback.kind === 'DISTRACTOR_CLOSED') {
            if (!this.state.closeTabsClosed.includes(tabId)) {
              this.state.closeTabsClosed = [...this.state.closeTabsClosed, tabId];
            }
            if (msg.feedback.completed === true) {
              this.state.closeTabsCompleted = true;
            }
          } else if (msg.feedback.kind === 'LECTURE_PENALTY') {
            if (!this.state.closeTabsWrong.includes(tabId)) {
              this.state.closeTabsWrong = [...this.state.closeTabsWrong, tabId];
            }
          }
        }
        this.emit('input');
        return;

      case 'INPUT_REJECTED':
        this.state.lastInputError = msg;
        this.setToast('warn', `${msg.code}: ${msg.message}`);
        return;

      case 'PERSONAL_ROUND_RESULT':
        this.state.personalResult = msg;
        this.emit('full');
        return;

      case 'ERROR':
        if (msg.code === 'INVALID_SESSION' || msg.code === 'ROOM_NOT_FOUND') {
          this.clearRoomState();
          this.setToast('error', `${msg.code}: ${msg.message}`);
          this.emit('full');
        } else {
          this.setToast('error', `${msg.code}: ${msg.message}`);
        }
        return;

      default: {
        const updateKind = this.applySequencedEvent(msg);
        if (updateKind) this.emit(updateKind);
        return;
      }
    }
  }

  private applySequencedEvent(ev: SequencedRoomEvent): UpdateKind | null {
    if (ev.seq <= this.state.lastSeq) return null;
    this.state.lastSeq = ev.seq;

    let kind: UpdateKind = 'full';

    switch (ev.type) {
      case 'PLAYER_JOINED':
        if (!this.state.players.some((p) => p.id === ev.player.id)) {
          this.state.players = [...this.state.players, ev.player];
        }
        this.state.playerCount = ev.playerCount;
        this.state.connectedCount = ev.connectedCount;
        kind = this.state.phase === 'LOBBY' ? 'full' : 'telemetry';
        break;

      case 'PLAYER_STATUS':
        this.state.players = this.state.players.map((p) =>
          p.id === ev.playerId ? { ...p, status: ev.status } : p,
        );
        this.state.connectedCount = ev.connectedCount;
        kind = this.state.phase === 'LOBBY' ? 'full' : 'telemetry';
        break;

      case 'PLAYER_REMOVED':
        this.state.players = this.state.players.filter((p) => p.id !== ev.playerId);
        this.state.playerCount = ev.playerCount;
        this.state.connectedCount = ev.connectedCount;
        kind = this.state.phase === 'LOBBY' ? 'full' : 'telemetry';
        break;

      case 'LEADER_CHANGED':
        this.state.players = this.state.players.map((p) => ({
          ...p,
          isLeader: p.id === ev.leaderId,
        }));
        kind = this.state.phase === 'LOBBY' || this.state.phase === 'PODIUM' ? 'full' : 'telemetry';
        break;

      case 'ROUND_PREPARE':
        this.state.phase = 'COUNTDOWN';
        this.state.completedCount = 0;
        this.state.lastRoundResults = null;
        this.state.personalResult = null;
        this.state.stayAwakeChoice = null;
        this.state.timeStopperChoice = null;
        this.state.closeTabsClosed = [];
        this.state.closeTabsWrong = [];
        this.state.closeTabsCompleted = false;
        this.state.lastInputAck = null;
        this.state.lastInputError = null;
        this.state.activeRound = {
          roundIndex: ev.roundIndex,
          totalRounds: ev.totalRounds,
          gameId: ev.gameId,
          gameName: ev.gameName,
          startAtServerTs: ev.startAtServerTs,
          endAtServerTs: ev.endAtServerTs,
          closeAtServerTs: ev.closeAtServerTs,
          durationMs: ev.durationMs,
        };
        break;

      case 'ROUND_DATA':
        if (this.state.activeRound && this.state.activeRound.roundIndex === ev.roundIndex) {
          this.state.activeRound = {
            ...this.state.activeRound,
            seed: ev.seed,
            publicData: ev.publicData,
          };
        }
        // During countdown, storing seed/publicData doesn't need to flash the countdown UI
        kind =
          this.state.activeRound && this.clockSync.serverNow() < this.state.activeRound.startAtServerTs
            ? 'telemetry'
            : 'full';
        break;

      case 'ROUND_PROGRESS':
        this.state.completedCount = ev.completedCount;
        kind = 'progress';
        break;

      case 'ROUND_RESULTS':
        this.state.phase = 'ROUND_RESULTS';
        this.state.lastRoundResults = ev;
        this.state.topLeaderboard = ev.topLeaderboard;
        {
          const scoreMap = new Map(ev.topLeaderboard.map((e) => [e.playerId, e]));
          this.state.players = this.state.players.map((p) => {
            const entry = scoreMap.get(p.id);
            return entry ? { ...p, score: entry.score, streak: entry.streak } : p;
          });
        }
        break;

      case 'PODIUM':
        this.state.phase = 'PODIUM';
        this.state.podium = ev.podium;
        this.state.topLeaderboard = ev.topLeaderboard;
        break;

      case 'ROOM_RESET':
        this.state.phase = 'LOBBY';
        this.state.players = ev.players;
        this.state.activeRound = null;
        this.state.lastRoundResults = null;
        this.state.personalResult = null;
        this.state.podium = [];
        this.state.topLeaderboard = [];
        break;
    }

    this.persistSession();
    return kind;
  }

  private applySnapshot(snapshot: RoomSnapshot, progress?: Record<string, unknown>): void {
    this.state.roomCode = snapshot.roomCode;
    this.state.phase = snapshot.phase;
    this.state.lastSeq = Math.max(this.state.lastSeq, snapshot.seq);
    this.state.settings = snapshot.settings;
    this.state.players = snapshot.players;
    this.state.playerCount = snapshot.playerCount;
    this.state.connectedCount = snapshot.connectedCount;
    this.state.activeRound = snapshot.activeRound;
    this.state.topLeaderboard = snapshot.topLeaderboard;

    const p = progress ?? snapshot.yourProgress;
    if (p && snapshot.activeRound) {
      if (snapshot.activeRound.gameId === 'stay-awake' && p.answered === true && typeof p.chosenIndex === 'number') {
        this.state.stayAwakeChoice = {
          optionIndex: p.chosenIndex,
          reactionMs: typeof p.reactionMs === 'number' ? p.reactionMs : 0,
        };
      }
      if (
        snapshot.activeRound.gameId === 'time-stopper' &&
        p.stopped === true &&
        typeof p.signedDeltaMs === 'number' &&
        typeof p.absErrorMs === 'number'
      ) {
        this.state.timeStopperChoice = {
          targetMs: Number(snapshot.activeRound.publicData?.targetMs ?? 5000),
          reactionMs: typeof p.reactionMs === 'number' ? p.reactionMs : 0,
          signedDeltaMs: p.signedDeltaMs,
          absErrorMs: p.absErrorMs,
        };
      }
      if (snapshot.activeRound.gameId === 'close-tabs') {
        this.state.closeTabsClosed = Array.isArray(p.closedDistractors) ? (p.closedDistractors as number[]) : [];
        this.state.closeTabsWrong = Array.isArray(p.wrongClicks) ? (p.wrongClicks as number[]) : [];
        this.state.closeTabsCompleted = p.completed === true;
      }
    }
  }

  private persistSession(): void {
    if (!this.state.roomCode || !this.state.sessionToken || !this.state.playerId) return;
    const me = this.state.players.find((p) => p.id === this.state.playerId);
    const data: StoredSession = {
      roomCode: this.state.roomCode,
      playerId: this.state.playerId,
      sessionToken: this.state.sessionToken,
      lastSeq: this.state.lastSeq,
      playerName: me?.name ?? '',
    };
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(data));
    } catch {
      // ignore storage quota errors
    }
  }

  private restoreStoredSession(): void {
    try {
      const raw = sessionStorage.getItem(SESSION_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as StoredSession;
      if (parsed.roomCode && parsed.sessionToken && parsed.playerId) {
        this.state.roomCode = parsed.roomCode;
        this.state.playerId = parsed.playerId;
        this.state.sessionToken = parsed.sessionToken;
        this.state.lastSeq = parsed.lastSeq || 0;
      }
    } catch {
      // ignore
    }
  }

  private clearRoomState(): void {
    this.state.roomCode = null;
    this.state.playerId = null;
    this.state.sessionToken = null;
    this.state.lastSeq = 0;
    this.state.phase = null;
    this.state.settings = null;
    this.state.players = [];
    this.state.activeRound = null;
    this.state.lastRoundResults = null;
    this.state.personalResult = null;
    this.state.podium = [];
    try {
      sessionStorage.removeItem(SESSION_KEY);
    } catch {
      // ignore
    }
  }

  private setToast(kind: 'info' | 'warn' | 'error' | 'success', text: string): void {
    this.state.toast = { kind, text };
    this.emit('toast');
    setTimeout(() => {
      if (this.state.toast?.text === text) {
        this.state.toast = null;
        this.emit('toast');
      }
    }, 3600);
  }
}
