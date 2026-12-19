import { SeededRandom } from '@game-platform/protocol';
import type { GameInputContext, GameInputResult, GameModule, PlayerRoundScore } from '@game-platform/engine';

interface ScenarioTemplate {
  prompt: string;
  correct: string;
  traps: [string, string, string];
  explanation: string;
}

const SCENARIOS: readonly ScenarioTemplate[] = [
  {
    prompt: 'قال الدكتور فجأة: «هذا الإثبات بالتحديد داخل في الاختبار النهائي»',
    correct: 'أكتب كل خطوة فوراً وأركز معه',
    traps: ['أغمض عيني دقيقتين فقط', 'أفتح المقاطع القصيرة بصمت', 'أبحث عن مطعم للغداء'],
    explanation: 'تدوين الفكرة في لحظتها ينقذ درجتك في الاختبار.',
  },
  {
    prompt: 'الدقيقة 42 من محاضرة الثامنة صباحاً وجفناك يغلقان من النعاس',
    correct: 'أشرب رشفة قهوة وأعتدل في جلستي',
    traps: ['أسند ذقني على يدي بهدوء', 'أعدّ بلاطات السقف', 'أخفض سطوع الجوال إلى الصفر'],
    explanation: 'الجلوس باستقامة مع القهوة يطرد النعاس الصباحي.',
  },
  {
    prompt: 'نظر الدكتور إلى صفّك وسأل: «ما الخوارزمية المضمونة بتعقيد O(N log N)؟»',
    correct: 'أجيب بثقة: الفرز بالدمج (Merge Sort)',
    traps: ['أُسقط القلم تحت الطاولة', 'أتظاهر بفحص إشارة الشبكة', 'أحدّق في صفحة فارغة'],
    explanation: 'خوارزمية Merge Sort تحافظ على تعقيد O(N log N) حتى في أسوأ الحالات.',
  },
  {
    prompt: 'اختبار سريع مفاجئ: ما رمز الإغلاق الطبيعي في بروتوكول WebSocket؟',
    correct: '1000 إغلاق طبيعي',
    traps: ['200 موافق', '404 غير موجود', '503 الخدمة متوقفة'],
    explanation: 'معيار RFC 6455 يخصص الرمز 1000 للإغلاق الطبيعي للاتصال.',
  },
  {
    prompt: 'همس زميلك يسأل: «ما بنية البيانات التي تعطي بحثاً بمتوسط O(1)؟»',
    correct: 'جدول التجزئة (Hash Table)',
    traps: ['القائمة المتصلة الأحادية', 'مصفوفة الفرز الفقاعي', 'شجرة ثنائية غير متوازنة'],
    explanation: 'جداول التجزئة تتيح الوصول للمفتاح بزمن ثابت في المتوسط.',
  },
  {
    prompt: 'سؤال معماري على الشاشة: من يملك ساعة اللعبة والنتائج في الأنظمة الحية؟',
    correct: 'الخادم المعتمد للغرفة',
    traps: ['متصفح منشئ الغرفة', 'التخزين المحلي في الجوال', 'اللاعب صاحب أقل تأخير'],
    explanation: 'لا يُعتمد أبداً على متصفح أي لاعب بصفته المرجع للنتائج أو الوقت.',
  },
  {
    prompt: 'وصلت بطارية جهازك إلى 4% قبل بدء العرض العملي مباشرة',
    correct: 'أوصل الشاحن وأخفض سطوع الشاشة',
    traps: ['أفتح 30 تبويباً جديداً', 'أبدأ تصدير فيديو بدقة عالية', 'أتجاهل تنبيه البطارية'],
    explanation: 'تأمين الطاقة أولاً يحفظ عملك حتى نهاية المحاضرة.',
  },
  {
    prompt: 'تحقّق سريع من الشبكات: أي البروتوكولات التالية يعمل فوق TCP؟',
    correct: 'اتصال WebSocket (ws/wss)',
    traps: ['حزم UDP الخام', 'رسائل ICMP Ping', 'بث ARP المحلي'],
    explanation: 'يبدأ WebSocket بترقية اتصال HTTP/1.1 عبر بروتوكول TCP.',
  },
];

export interface StayAwakeRoundState {
  seed: number;
  prompt: string;
  options: string[];
  correctIndex: number;
  explanation: string;
}

export interface StayAwakePlayerProgress {
  answered: boolean;
  chosenIndex: number | null;
  reactionMs: number | null;
}

/**
 * Game 1: Stay Awake! (Kahoot-style Speed Choice / Reflex)
 * - Tests single-shot fair latency-compensated response timing.
 * - Answer key (`correctIndex`) stays strictly server-side until `ROUND_RESULTS`.
 */
export const stayAwakeGame: GameModule<StayAwakeRoundState, StayAwakePlayerProgress> = {
  metadata: {
    id: 'stay-awake',
    name: 'اصحَ في المحاضرة',
    description: 'اختر التصرف الصحيح قبل انتهاء الوقت؛ سرعة الاستجابة العادلة تمنحك نقاطاً أعلى',
    defaultDurationMs: 7000,
    minPlayers: 1,
    maxPlayers: 200,
  },

  createRoundState(seed: number, roundIndex: number): StayAwakeRoundState {
    const rng = new SeededRandom(seed);
    const scenario = SCENARIOS[(rng.int(0, SCENARIOS.length - 1) + roundIndex) % SCENARIOS.length]!;
    const tagged = [
      { text: scenario.correct, isCorrect: true },
      { text: scenario.traps[0], isCorrect: false },
      { text: scenario.traps[1], isCorrect: false },
      { text: scenario.traps[2], isCorrect: false },
    ];
    const shuffled = rng.shuffle(tagged);
    const correctIndex = shuffled.findIndex((item) => item.isCorrect);

    return {
      seed,
      prompt: scenario.prompt,
      options: shuffled.map((item) => item.text),
      correctIndex,
      explanation: scenario.explanation,
    };
  },

  getPublicData(state: StayAwakeRoundState): Record<string, unknown> {
    // SECURITY: correctIndex is intentionally NOT exposed to clients during play!
    return {
      prompt: state.prompt,
      options: state.options,
    };
  },

  createPlayerProgress(): StayAwakePlayerProgress {
    return {
      answered: false,
      chosenIndex: null,
      reactionMs: null,
    };
  },

  getPublicPlayerProgress(progress: StayAwakePlayerProgress): Record<string, unknown> {
    return {
      answered: progress.answered,
      chosenIndex: progress.chosenIndex,
      reactionMs: progress.reactionMs,
    };
  },

  handleInput(ctx: GameInputContext<StayAwakeRoundState, StayAwakePlayerProgress>): GameInputResult {
    if (ctx.progress.answered) {
      return {
        accepted: false,
        code: 'DUPLICATE_ACTION',
        message: 'You have already submitted an answer for this round',
      };
    }

    const optionIndex = ctx.payload.optionIndex;
    if (
      typeof optionIndex !== 'number' ||
      !Number.isInteger(optionIndex) ||
      optionIndex < 0 ||
      optionIndex >= ctx.state.options.length
    ) {
      return {
        accepted: false,
        code: 'INVALID_INPUT',
        message: 'optionIndex must be an integer between 0 and 3',
      };
    }

    ctx.progress.answered = true;
    ctx.progress.chosenIndex = optionIndex;
    ctx.progress.reactionMs = ctx.reactionMs;

    return {
      accepted: true,
      completed: true,
      feedback: {
        lockedIn: true,
        chosenIndex: optionIndex,
        reactionMs: ctx.reactionMs,
      },
    };
  },

  scorePlayer(
    state: StayAwakeRoundState,
    progress: StayAwakePlayerProgress,
    durationMs: number,
  ): PlayerRoundScore {
    if (!progress.answered || progress.chosenIndex === null || progress.reactionMs === null) {
      return {
        points: 0,
        correct: false,
        details: { outcome: 'NO_ANSWER' },
      };
    }

    const correct = progress.chosenIndex === state.correctIndex;
    if (!correct) {
      return {
        points: 0,
        correct: false,
        details: {
          outcome: 'WRONG',
          chosenIndex: progress.chosenIndex,
          correctIndex: state.correctIndex,
          reactionMs: progress.reactionMs,
        },
      };
    }

    // Kahoot-style speed curve: 500 base + up to 500 speed bonus based on fair reactionMs
    const ratio = Math.max(0, Math.min(1, progress.reactionMs / Math.max(1, durationMs)));
    const points = Math.round(500 + 500 * (1 - ratio));

    return {
      points,
      correct: true,
      details: {
        outcome: 'CORRECT',
        chosenIndex: progress.chosenIndex,
        reactionMs: progress.reactionMs,
      },
    };
  },

  getRevealData(state: StayAwakeRoundState): Record<string, unknown> {
    return {
      correctIndex: state.correctIndex,
      correctText: state.options[state.correctIndex],
      explanation: state.explanation,
    };
  },
};
