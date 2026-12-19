import { SeededRandom } from '@game-platform/protocol';
import type {
  GameInputContext,
  GameInputResult,
  GameModule,
  PlayerRoundScore,
} from '@game-platform/engine';

export interface TimeStopperRoundState {
  seed: number;
  /** Target elapsed ms from round start where the countdown hits exactly 0.000 s. */
  targetMs: number;
  /** Total round window (targetMs + 2000 ms overshoot window so late presses still register). */
  roundWindowMs: number;
}

export interface TimeStopperPlayerProgress {
  stopped: boolean;
  reactionMs: number | null;
  /** Signed offset from 0.000 s: negative = early, 0 = exact, positive = late. */
  signedDeltaMs: number | null;
  absErrorMs: number | null;
}

const TARGET_CHOICES_MS = [4000, 4500, 5000, 5500, 6000] as const;
/** Full score decay window: 0 ms error -> 1000 pts, >= 1500 ms error -> 0 pts. */
const MAX_SCORABLE_ERROR_MS = 1500;
/** Perfect bullseye deadzone for 1000 points. */
const BULLSEYE_MS = 15;
/** Within +-350 ms counts as a streak hit. */
const STREAK_THRESHOLD_MS = 350;

/**
 * Game 3: Time Stopper
 * - Countdown starts at a deterministic seeded duration (4.0 s – 6.0 s) and ticks past 0.000 s.
 * - Players hit Stop (or Space) trying to land as close to 0.000 s as possible.
 * - Authoritative server uses latency-compensated `reactionMs` so 40 ms and 400 ms players compete fairly.
 */
export const timeStopperGame: GameModule<TimeStopperRoundState, TimeStopperPlayerProgress> = {
  metadata: {
    id: 'time-stopper',
    name: 'موقف الوقت',
    description: 'أوقف العدّ التنازلي أقرب ما يمكن إلى 0.000 ثانية فور انطلاقه',
    defaultDurationMs: 8000,
    minPlayers: 1,
    maxPlayers: 200,
  },

  createRoundState(seed: number): TimeStopperRoundState {
    const rng = new SeededRandom(seed);
    const targetMs = rng.pick(TARGET_CHOICES_MS);
    return {
      seed,
      targetMs,
      roundWindowMs: 8000,
    };
  },

  getPublicData(state: TimeStopperRoundState): Record<string, unknown> {
    return {
      targetMs: state.targetMs,
    };
  },

  createPlayerProgress(): TimeStopperPlayerProgress {
    return {
      stopped: false,
      reactionMs: null,
      signedDeltaMs: null,
      absErrorMs: null,
    };
  },

  getPublicPlayerProgress(progress: TimeStopperPlayerProgress): Record<string, unknown> {
    return {
      stopped: progress.stopped,
      reactionMs: progress.reactionMs,
      signedDeltaMs: progress.signedDeltaMs,
      absErrorMs: progress.absErrorMs,
    };
  },

  handleInput(
    ctx: GameInputContext<TimeStopperRoundState, TimeStopperPlayerProgress>,
  ): GameInputResult {
    if (ctx.progress.stopped) {
      return {
        accepted: false,
        code: 'DUPLICATE_ACTION',
        message: 'You have already stopped the timer this round',
      };
    }

    if (ctx.payload.action !== 'stop') {
      return {
        accepted: false,
        code: 'INVALID_INPUT',
        message: 'Expected payload { action: "stop" }',
      };
    }

    const signedDeltaMs = Math.round(ctx.reactionMs - ctx.state.targetMs);
    const absErrorMs = Math.abs(signedDeltaMs);

    ctx.progress.stopped = true;
    ctx.progress.reactionMs = ctx.reactionMs;
    ctx.progress.signedDeltaMs = signedDeltaMs;
    ctx.progress.absErrorMs = absErrorMs;

    return {
      accepted: true,
      completed: true,
      feedback: {
        stopped: true,
        targetMs: ctx.state.targetMs,
        reactionMs: ctx.reactionMs,
        signedDeltaMs,
        absErrorMs,
      },
    };
  },

  scorePlayer(
    state: TimeStopperRoundState,
    progress: TimeStopperPlayerProgress,
  ): PlayerRoundScore {
    if (!progress.stopped || progress.absErrorMs === null || progress.signedDeltaMs === null) {
      return {
        points: 0,
        correct: false,
        details: { outcome: 'NO_STOP', targetMs: state.targetMs },
      };
    }

    const absErr = progress.absErrorMs;
    let points = 0;
    if (absErr <= BULLSEYE_MS) {
      points = 1000;
    } else if (absErr < MAX_SCORABLE_ERROR_MS) {
      const ratio = (absErr - BULLSEYE_MS) / (MAX_SCORABLE_ERROR_MS - BULLSEYE_MS);
      points = Math.round(1000 * (1 - ratio));
    }

    const correct = absErr <= STREAK_THRESHOLD_MS;
    return {
      points,
      correct,
      details: {
        outcome: absErr <= BULLSEYE_MS ? 'EXACT' : correct ? 'CLOSE' : 'MISS',
        targetMs: state.targetMs,
        signedDeltaMs: progress.signedDeltaMs,
        absErrorMs: absErr,
      },
    };
  },

  getRevealData(state: TimeStopperRoundState): Record<string, unknown> {
    return {
      targetMs: state.targetMs,
      targetSeconds: +(state.targetMs / 1000).toFixed(2),
    };
  },
};
