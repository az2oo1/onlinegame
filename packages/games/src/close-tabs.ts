import { SeededRandom } from '@game-platform/protocol';
import type { GameInputContext, GameInputResult, GameModule, PlayerRoundScore } from '@game-platform/engine';

export interface BrowserTabItem {
  id: number;
  title: string;
  domain: string;
  icon: string;
  isDistractor: boolean;
}

const DISTRACTOR_POOL: readonly { title: string; domain: string; icon: string }[] = [
  { title: 'مقاطع قطط متتالية', domain: 'tube.watch', icon: 'video' },
  { title: 'تخفيض 80% ينتهي الآن', domain: 'shopnow.deal', icon: 'shopping-bag' },
  { title: 'مجموعة الدردشة (47 رسالة)', domain: 'chat.ping', icon: 'message-circle' },
  { title: 'دوامة ويكيبيديا الساعة الثانية فجراً', domain: 'wiki.rabbit', icon: 'compass' },
  { title: 'طابور مباراة تصنيفية', domain: 'arena.gg', icon: 'gamepad' },
  { title: 'سلسلة منشورات ساخرة', domain: 'scroll.feed', icon: 'flame' },
  { title: 'متابعة طلب العشاء', domain: 'crave.eat', icon: 'utensils' },
  { title: 'طرح تذاكر الحفل', domain: 'tix.live', icon: 'ticket' },
];

const LECTURE_POOL: readonly { title: string; domain: string; icon: string }[] = [
  { title: 'شرائح المحاضرة التاسعة', domain: 'uni.edu', icon: 'file-text' },
  { title: 'ملخص الاختبار النهائي', domain: 'uni.edu', icon: 'book-open' },
  { title: 'كود المعمل الرابع', domain: 'git.uni.edu', icon: 'code' },
  { title: 'خطة المقرر الدراسي', domain: 'portal.uni.edu', icon: 'bookmark' },
  { title: 'الساعات المكتبية للدكتور', domain: 'uni.edu', icon: 'graduation-cap' },
  { title: 'مذكرات الخوارزميات', domain: 'notes.uni.edu', icon: 'notebook' },
];

export interface CloseTabsRoundState {
  seed: number;
  tabs: BrowserTabItem[];
  distractorIds: Set<number>;
  totalDistractors: number;
}

export interface CloseTabsPlayerProgress {
  closedDistractors: Set<number>;
  wrongClicks: Set<number>;
  completed: boolean;
  finishReactionMs: number | null;
}

/**
 * Game 2: Close the Distracting Tabs! (Multi-Action Deterministic Board)
 * - Tests multi-input authoritative state, deterministic seeded board layout,
 *   reconnect mid-round progress restoration, and anti-cheat tab validation.
 */
export const closeTabsGame: GameModule<CloseTabsRoundState, CloseTabsPlayerProgress> = {
  metadata: {
    id: 'close-tabs',
    name: 'أغلق التبويبات المشتّتة',
    description: 'أغلق التبويبات المشتّتة الخمسة وأبقِ تبويبات الجامعة uni.edu مفتوحة',
    defaultDurationMs: 8500,
    minPlayers: 1,
    maxPlayers: 200,
  },

  createRoundState(seed: number): CloseTabsRoundState {
    const rng = new SeededRandom(seed);
    const distractors = rng.shuffle(DISTRACTOR_POOL).slice(0, 5).map((item) => ({
      ...item,
      isDistractor: true,
    }));
    const lectureTabs = rng.shuffle(LECTURE_POOL).slice(0, 4).map((item) => ({
      ...item,
      isDistractor: false,
    }));

    const combined = rng.shuffle([...distractors, ...lectureTabs]);
    const tabs: BrowserTabItem[] = combined.map((t, idx) => ({
      id: idx,
      title: t.title,
      domain: t.domain,
      icon: t.icon,
      isDistractor: t.isDistractor,
    }));

    const distractorIds = new Set<number>(tabs.filter((t) => t.isDistractor).map((t) => t.id));
    return {
      seed,
      tabs,
      distractorIds,
      totalDistractors: distractorIds.size,
    };
  },

  getPublicData(state: CloseTabsRoundState): Record<string, unknown> {
    // Clients render the exact deterministic board without receiving isDistractor flags
    return {
      totalDistractors: state.totalDistractors,
      tabs: state.tabs.map((t) => ({
        id: t.id,
        title: t.title,
        domain: t.domain,
        icon: t.icon,
      })),
    };
  },

  createPlayerProgress(): CloseTabsPlayerProgress {
    return {
      closedDistractors: new Set(),
      wrongClicks: new Set(),
      completed: false,
      finishReactionMs: null,
    };
  },

  getPublicPlayerProgress(progress: CloseTabsPlayerProgress): Record<string, unknown> {
    return {
      closedDistractors: Array.from(progress.closedDistractors),
      wrongClicks: Array.from(progress.wrongClicks),
      completed: progress.completed,
      finishReactionMs: progress.finishReactionMs,
    };
  },

  handleInput(ctx: GameInputContext<CloseTabsRoundState, CloseTabsPlayerProgress>): GameInputResult {
    if (ctx.progress.completed) {
      return {
        accepted: false,
        code: 'DUPLICATE_ACTION',
        message: 'You already closed all distracting tabs',
      };
    }

    const tabId = ctx.payload.tabId;
    if (
      typeof tabId !== 'number' ||
      !Number.isInteger(tabId) ||
      tabId < 0 ||
      tabId >= ctx.state.tabs.length
    ) {
      return {
        accepted: false,
        code: 'INVALID_INPUT',
        message: 'Invalid tabId',
      };
    }

    if (ctx.progress.closedDistractors.has(tabId) || ctx.progress.wrongClicks.has(tabId)) {
      return {
        accepted: false,
        code: 'DUPLICATE_ACTION',
        message: 'Tab already clicked',
      };
    }

    if (ctx.state.distractorIds.has(tabId)) {
      ctx.progress.closedDistractors.add(tabId);
      const completed = ctx.progress.closedDistractors.size === ctx.state.totalDistractors;
      if (completed) {
        ctx.progress.completed = true;
        ctx.progress.finishReactionMs = ctx.reactionMs;
      }
      return {
        accepted: true,
        completed,
        feedback: {
          tabId,
          kind: 'DISTRACTOR_CLOSED',
          closedCount: ctx.progress.closedDistractors.size,
          totalDistractors: ctx.state.totalDistractors,
          completed,
        },
      };
    } else {
      ctx.progress.wrongClicks.add(tabId);
      return {
        accepted: true,
        completed: false,
        feedback: {
          tabId,
          kind: 'LECTURE_PENALTY',
          wrongCount: ctx.progress.wrongClicks.size,
        },
      };
    }
  },

  scorePlayer(
    state: CloseTabsRoundState,
    progress: CloseTabsPlayerProgress,
    durationMs: number,
  ): PlayerRoundScore {
    const closed = progress.closedDistractors.size;
    const wrong = progress.wrongClicks.size;
    const basePoints = closed * 120; // up to 600
    let speedBonus = 0;

    if (progress.completed && progress.finishReactionMs !== null) {
      const ratio = Math.max(0, Math.min(1, progress.finishReactionMs / Math.max(1, durationMs)));
      speedBonus = Math.round(400 * (1 - ratio));
    }

    const penalty = wrong * 150;
    const points = Math.max(0, basePoints + speedBonus - penalty);
    const correct = progress.completed && wrong === 0;

    return {
      points,
      correct,
      details: {
        closedDistractors: closed,
        totalDistractors: state.totalDistractors,
        wrongClicks: wrong,
        completed: progress.completed,
        finishReactionMs: progress.finishReactionMs,
        speedBonus,
        penalty,
      },
    };
  },

  getRevealData(state: CloseTabsRoundState): Record<string, unknown> {
    return {
      distractorIds: Array.from(state.distractorIds),
      lectureIds: state.tabs.filter((t) => !t.isDistractor).map((t) => t.id),
    };
  },
};
