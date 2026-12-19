export type RoomPhase =
  | 'LOBBY'
  | 'COUNTDOWN'
  | 'PLAYING'
  | 'ROUND_RESULTS'
  | 'PODIUM';

export type PlayerStatus = 'CONNECTED' | 'DISCONNECTED';

export interface PlayerPublicInfo {
  id: string;
  name: string;
  avatarColor: string;
  universityId?: string;
  score: number;
  streak: number;
  status: PlayerStatus;
  isLeader: boolean;
}

export interface LeaderboardEntry {
  playerId: string;
  name: string;
  avatarColor: string;
  universityId?: string;
  score: number;
  roundPoints: number;
  streak: number;
  rank: number;
  status: PlayerStatus;
}

export interface GameMetadata {
  id: string;
  name: string;
  description: string;
  defaultDurationMs: number;
  minPlayers: number;
  maxPlayers: number;
}

export interface RoomSettings {
  maxPlayers: number;
  totalRounds: number;
  gameIds: string[];
  /** Lead time before a round starts so high-latency devices sync to the exact same start timestamp. */
  prepareLeadMs: number;
  /** Duration to show round scoreboard before next round starts. */
  resultsDurationMs: number;
  /** How long a disconnected player's slot/score is preserved before eviction (default 15_000ms >= 10s). */
  reconnectGraceMs: number;
  /** Network arrival grace after playable endAtServerTs before hard close. */
  networkGraceMs: number;
}

export interface ActiveRoundPublicState {
  roundIndex: number;
  totalRounds: number;
  gameId: string;
  gameName: string;
  startAtServerTs: number;
  endAtServerTs: number;
  closeAtServerTs: number;
  durationMs: number;
  /** Only populated once ROUND_DATA is released (T - dataRevealLeadMs) to prevent early peeking. */
  seed?: number;
  publicData?: Record<string, unknown>;
}

export interface RoomSnapshot {
  roomCode: string;
  phase: RoomPhase;
  seq: number;
  serverNow: number;
  settings: RoomSettings;
  playerCount: number;
  connectedCount: number;
  players: PlayerPublicInfo[];
  activeRound: ActiveRoundPublicState | null;
  topLeaderboard: LeaderboardEntry[];
  yourProgress?: Record<string, unknown>;
}

// ============================================================================
// Client -> Server Messages (Strictly validated inputs only)
// ============================================================================

export interface C2SClockPing {
  type: 'CLOCK_PING';
  pingId: number;
  clientSendTs: number;
}

export interface C2SHeartbeatPong {
  type: 'HEARTBEAT_PONG';
  nonce: number;
}

export interface C2SCreateRoom {
  type: 'CREATE_ROOM';
  playerName: string;
  universityId?: string;
  settings?: {
    maxPlayers?: number;
    totalRounds?: number;
    gameIds?: string[];
  };
}

export interface C2SJoinRoom {
  type: 'JOIN_ROOM';
  roomCode: string;
  playerName: string;
  universityId?: string;
}

export interface C2SReconnect {
  type: 'RECONNECT';
  roomCode: string;
  sessionToken: string;
  lastSeq: number;
}

export interface C2SStartGame {
  type: 'START_GAME';
}

export interface C2SPlayAgain {
  type: 'PLAY_AGAIN';
}

export interface C2SGameInput {
  type: 'GAME_INPUT';
  roundIndex: number;
  actionId: string;
  /** Client's clock-synced estimate of when the user clicked (never trusted blindly; clamped by server). */
  clientActionServerTs: number;
  payload: Record<string, unknown>;
}

export interface C2SLeaveRoom {
  type: 'LEAVE_ROOM';
}

export type C2SMessage =
  | C2SClockPing
  | C2SHeartbeatPong
  | C2SCreateRoom
  | C2SJoinRoom
  | C2SReconnect
  | C2SStartGame
  | C2SPlayAgain
  | C2SGameInput
  | C2SLeaveRoom;

// ============================================================================
// Server -> Client Messages
// ============================================================================

export type ErrorCode =
  | 'INVALID_MESSAGE'
  | 'PAYLOAD_TOO_LARGE'
  | 'RATE_LIMITED'
  | 'ROOM_NOT_FOUND'
  | 'ROOM_FULL'
  | 'GAME_ALREADY_STARTED'
  | 'NOT_IN_ROOM'
  | 'NOT_LEADER'
  | 'NOT_ENOUGH_PLAYERS'
  | 'INVALID_SESSION'
  | 'SESSION_SUPERSEDED'
  | 'ROUND_NOT_ACTIVE'
  | 'ROUND_NOT_STARTED'
  | 'ROUND_CLOSED'
  | 'LATE_SUBMISSION'
  | 'DUPLICATE_ACTION'
  | 'INVALID_INPUT'
  | 'INVALID_GAME_ID';

/** Non-sequenced transport / control messages */
export interface S2CWelcome {
  type: 'WELCOME';
  connectionId: string;
  serverNow: number;
  availableGames: GameMetadata[];
}

export interface S2CClockPong {
  type: 'CLOCK_PONG';
  pingId: number;
  clientSendTs: number;
  serverRecvTs: number;
  serverSendTs: number;
  measuredHalfRttMs: number;
}

export interface S2CHeartbeatPing {
  type: 'HEARTBEAT_PING';
  nonce: number;
  serverSendTs: number;
}

export interface S2CJoined {
  type: 'JOINED';
  roomCode: string;
  playerId: string;
  sessionToken: string;
  snapshot: RoomSnapshot;
}

export interface S2CReconnectAck {
  type: 'RECONNECT_ACK';
  roomCode: string;
  playerId: string;
  currentSeq: number;
  /** Missed sequenced events strictly in ascending order when ring buffer covers lastSeq. */
  replayedEvents: SequencedRoomEvent[];
  /** Full snapshot sent when client was too far behind or on fresh page reload. */
  snapshot: RoomSnapshot;
  yourProgress?: Record<string, unknown>;
}

export interface S2CInputAck {
  type: 'INPUT_ACK';
  roundIndex: number;
  actionId: string;
  accepted: boolean;
  effectiveActionTs: number;
  reactionMs: number;
  feedback?: Record<string, unknown>;
}

export interface S2CInputRejected {
  type: 'INPUT_REJECTED';
  roundIndex: number;
  actionId: string;
  code: ErrorCode;
  message: string;
}

export interface S2CPersonalRoundResult {
  type: 'PERSONAL_ROUND_RESULT';
  roundIndex: number;
  playerId: string;
  rank: number;
  totalPlayers: number;
  roundPoints: number;
  totalScore: number;
  streak: number;
  details: Record<string, unknown>;
}

export interface S2CError {
  type: 'ERROR';
  code: ErrorCode;
  message: string;
}

/** Sequenced room events — stored in RoomEventLog for ordered, duplicate-free replay */
export interface RoomEventBase {
  seq: number;
  serverTs: number;
}

export interface S2CPlayerJoined extends RoomEventBase {
  type: 'PLAYER_JOINED';
  player: PlayerPublicInfo;
  playerCount: number;
  connectedCount: number;
}

export interface S2CPlayerStatus extends RoomEventBase {
  type: 'PLAYER_STATUS';
  playerId: string;
  status: PlayerStatus;
  connectedCount: number;
}

export interface S2CPlayerRemoved extends RoomEventBase {
  type: 'PLAYER_REMOVED';
  playerId: string;
  reason: 'LEFT' | 'RECONNECT_TIMEOUT';
  playerCount: number;
  connectedCount: number;
}

export interface S2CLeaderChanged extends RoomEventBase {
  type: 'LEADER_CHANGED';
  leaderId: string;
}

export interface S2CRoundPrepare extends RoomEventBase {
  type: 'ROUND_PREPARE';
  roundIndex: number;
  totalRounds: number;
  gameId: string;
  gameName: string;
  startAtServerTs: number;
  endAtServerTs: number;
  closeAtServerTs: number;
  durationMs: number;
}

export interface S2CRoundData extends RoomEventBase {
  type: 'ROUND_DATA';
  roundIndex: number;
  gameId: string;
  seed: number;
  publicData: Record<string, unknown>;
}

export interface S2CRoundProgress extends RoomEventBase {
  type: 'ROUND_PROGRESS';
  roundIndex: number;
  completedCount: number;
  totalPlayers: number;
}

export interface S2CRoundResults extends RoomEventBase {
  type: 'ROUND_RESULTS';
  roundIndex: number;
  gameId: string;
  reveal: Record<string, unknown>;
  topLeaderboard: LeaderboardEntry[];
  totalPlayers: number;
  nextRoundAtServerTs: number | null;
}

export interface S2CPodium extends RoomEventBase {
  type: 'PODIUM';
  podium: LeaderboardEntry[];
  topLeaderboard: LeaderboardEntry[];
  totalPlayers: number;
}

export interface S2CRoomReset extends RoomEventBase {
  type: 'ROOM_RESET';
  players: PlayerPublicInfo[];
}

export type SequencedRoomEvent =
  | S2CPlayerJoined
  | S2CPlayerStatus
  | S2CPlayerRemoved
  | S2CLeaderChanged
  | S2CRoundPrepare
  | S2CRoundData
  | S2CRoundProgress
  | S2CRoundResults
  | S2CPodium
  | S2CRoomReset;

export type S2CMessage =
  | S2CWelcome
  | S2CClockPong
  | S2CHeartbeatPing
  | S2CJoined
  | S2CReconnectAck
  | S2CInputAck
  | S2CInputRejected
  | S2CPersonalRoundResult
  | S2CError
  | SequencedRoomEvent;
