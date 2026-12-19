import type { ErrorCode, GameMetadata } from '@game-platform/protocol';

export interface GameInputContext<TRoundState, TPlayerProgress> {
  readonly state: TRoundState;
  readonly progress: TPlayerProgress;
  readonly playerId: string;
  readonly actionId: string;
  readonly payload: Record<string, unknown>;
  /** Server-verified, latency-compensated action timestamp. */
  readonly effectiveActionTs: number;
  /** Elapsed ms since round startAtServerTs. */
  readonly reactionMs: number;
  readonly durationMs: number;
}

export type GameInputResult =
  | {
      accepted: true;
      /** True when this player has finished all required actions for the round. */
      completed: boolean;
      feedback?: Record<string, unknown>;
    }
  | {
      accepted: false;
      code: ErrorCode;
      message: string;
    };

export interface PlayerRoundScore {
  points: number;
  correct: boolean;
  details: Record<string, unknown>;
}

/**
 * Modular Game Plugin Interface.
 * Implement this interface and register it with `GameRegistry` to add a new
 * minigame to the platform without touching the engine, networking, or room lifecycle.
 */
export interface GameModule<
  TRoundState = unknown,
  TPlayerProgress = unknown,
> {
  readonly metadata: GameMetadata;

  /** Deterministically constructs the authoritative round state from a uint32 seed. */
  createRoundState(seed: number, roundIndex: number): TRoundState;

  /**
   * Returns the public payload broadcast to clients in `ROUND_DATA`.
   * Must NEVER expose secret answers or future rounds.
   */
  getPublicData(state: TRoundState): Record<string, unknown>;

  /** Initializes per-player state for this round. */
  createPlayerProgress(state: TRoundState): TPlayerProgress;

  /** Serializes a player's current round progress for seamless reconnect restoration. */
  getPublicPlayerProgress(progress: TPlayerProgress): Record<string, unknown>;

  /** Authoritatively validates and applies a single player input. */
  handleInput(ctx: GameInputContext<TRoundState, TPlayerProgress>): GameInputResult;

  /** Computes authoritative points for a player when the round closes. */
  scorePlayer(
    state: TRoundState,
    progress: TPlayerProgress,
    durationMs: number,
  ): PlayerRoundScore;

  /** Public reveal sent to all players in `ROUND_RESULTS` (e.g. correct answer key). */
  getRevealData(state: TRoundState): Record<string, unknown>;
}
