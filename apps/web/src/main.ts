import './styles.css';
import type { LeaderboardEntry } from '@game-platform/protocol';
import { GameClient, type UpdateKind } from './client-sdk.js';
import { icon } from './icons.js';
import { SAUDI_UNIVERSITIES, getUniversityById } from './universities.js';

const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
const wsUrl = `${wsProto}//${location.host}/ws`;
const client = new GameClient(wsUrl);

const app = document.getElementById('app')!;

function esc(str: string): string {
  return str
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatStatusLabel(status: string): string {
  switch (status) {
    case 'CONNECTED':
      return 'متصل';
    case 'RECONNECTING':
      return 'إعادة الاتصال';
    case 'CONNECTING':
      return 'جارٍ الاتصال';
    case 'SUPERSEDED':
      return 'نُقلت إلى تبويب آخر';
    default:
      return 'غير متصل';
  }
}

function formatClock(ms: number): string {
  const clamped = Math.max(0, ms);
  const totalSec = clamped / 1000;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${secs.toFixed(1).padStart(4, '0')}`;
}

function formatStopperClock(remainingMs: number): string {
  const sign = remainingMs < 0 ? '-' : '';
  const absSec = Math.abs(remainingMs) / 1000;
  return `${sign}${absSec.toFixed(3).padStart(6, '0')}`;
}

function formatSignedError(signedDeltaMs: number): string {
  if (Math.abs(signedDeltaMs) <= 15) {
    const sign = signedDeltaMs >= 0 ? '+' : '';
    return `0.000 ثانية — دقة تامة (<bdi dir="ltr">${sign}${signedDeltaMs} ms</bdi>)`;
  }
  const absSec = (Math.abs(signedDeltaMs) / 1000).toFixed(3);
  return signedDeltaMs < 0
    ? `مبكراً بمقدار <bdi dir="ltr">${absSec}</bdi> ثانية`
    : `متأخراً بمقدار <bdi dir="ltr">${absSec}</bdi> ثانية`;
}

function gameDisplayName(id: string): string {
  const found = client.state.availableGames.find((g) => g.id === id);
  if (found) return found.name;
  if (id === 'time-stopper') return 'موقف الوقت';
  if (id === 'stay-awake') return 'اصحَ في المحاضرة';
  if (id === 'close-tabs') return 'أغلق التبويبات المشتّتة';
  return id;
}

function renderUniMini(universityId?: string, fallbackColor?: string): string {
  const uni = getUniversityById(universityId);
  if (uni) {
    return `<span class="uni-mini" title="${esc(uni.name)}"><img src="${esc(uni.logo)}" alt="${esc(uni.name)}" /></span>`;
  }
  return `<span class="player-swatch" style="background-color:${esc(fallbackColor ?? '#7b7266')}"></span>`;
}

const FIXED_MAX_PLAYERS = 8;

interface UniversityLeaderboardRow {
  universityId: string;
  points: number;
  roundsScored: number;
  uniquePlayers: number;
}

let universityStandings: UniversityLeaderboardRow[] = [];

function formatRoundsArabic(n: number): string {
  if (n === 1) return 'جولة واحدة';
  if (n === 2) return 'جولتان';
  if (n <= 10) return `${n} جولات`;
  return `${n} جولة`;
}

async function fetchUniversityLeaderboard(): Promise<void> {
  try {
    const res = await fetch('/api/leaderboard/universities');
    if (!res.ok) return;
    const data = (await res.json()) as { standings?: UniversityLeaderboardRow[] };
    if (Array.isArray(data.standings)) {
      universityStandings = data.standings;
      const lbBody = document.getElementById('uni-lb-body');
      if (lbBody) {
        lbBody.innerHTML = renderUniversityLeaderboardRows();
      }
    }
  } catch {
    // ignore transient offline fetch
  }
}

function renderUniversityLeaderboardRows(): string {
  const byId = new Map(universityStandings.map((r) => [r.universityId, r]));
  const combined = SAUDI_UNIVERSITIES.map((u) => {
    const stat = byId.get(u.id);
    return {
      uni: u,
      points: stat?.points ?? 0,
      roundsScored: stat?.roundsScored ?? 0,
      uniquePlayers: stat?.uniquePlayers ?? 0,
    };
  }).sort((a, b) => b.points - a.points || b.roundsScored - a.roundsScored);

  const maxPoints = Math.max(1, combined[0]?.points ?? 0);

  return combined
    .map((row, idx) => {
      const rank = idx + 1;
      const pct = row.points > 0 ? Math.max(4, Math.round((row.points / maxPoints) * 100)) : 0;
      const isMine = row.uni.id === profileUniversityId;
      return `
        <tr class="${isMine ? 'is-me' : ''}">
          <td class="mono"><bdi dir="ltr">#${rank}</bdi></td>
          <td>
            <span style="display:inline-flex;align-items:center;gap:10px">
              ${renderUniMini(row.uni.id)}
              <span>${esc(row.uni.name)}${isMine ? ' (جامعتك)' : ''}</span>
              <span class="meta">${esc(row.uni.city)}</span>
            </span>
          </td>
          <td class="num-col mono">${row.uniquePlayers}</td>
          <td class="num-col mono">
            <span class="score-bar-track" aria-hidden="true">
              <span class="score-bar-fill" style="display:block;width:${pct}%"></span>
            </span>
            <strong>${row.points}</strong>
          </td>
        </tr>
      `;
    })
    .join('');
}

const urlParams = new URLSearchParams(location.search);
let profileName = (localStorage.getItem('pulsearena_name') ?? '').trim();
let profileUniversityId = localStorage.getItem('pulsearena_uni') ?? '';
let editingProfile = !(profileName.length > 0 && Boolean(getUniversityById(profileUniversityId)));

let draftName = profileName;
let draftUniversityId = profileUniversityId;
let uniSearchQuery = '';
let draftRoomCode = (urlParams.get('room') ?? '').toUpperCase();
let draftRounds = 3;
let selectedGameIds: string[] = ['time-stopper', 'stay-awake', 'close-tabs'];
let benchOpen = false;
let copyFeedback = false;

let rafHandle = 0;
let lastScreenKey = '';

let telemetryEl!: HTMLElement;
let stageEl!: HTMLElement;
let footerEl!: HTMLElement;
let toastRootEl!: HTMLElement;

function mountShell(): void {
  app.innerHTML = `
    <div class="app-shell">
      <header class="topbar">
        <div class="brand">
          <span class="brand-mark" aria-hidden="true">
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
              <rect x="1" y="1" width="4" height="4" rx="1" fill="currentColor" />
              <rect x="7" y="1" width="4" height="4" rx="1" fill="currentColor" opacity="0.45" />
              <rect x="1" y="7" width="4" height="4" rx="1" fill="currentColor" opacity="0.45" />
              <rect x="7" y="7" width="4" height="4" rx="1" fill="#c9441e" />
            </svg>
          </span>
          <span>ساحة نبض</span>
        </div>
        <div class="telemetry-rail" id="telemetry-rail" aria-label="حالة الاتصال والتزامن"></div>
      </header>

      <main class="stage" id="stage"></main>

      <footer class="footer-wrap" id="footer-wrap"></footer>
    </div>
    <div id="toast-root"></div>
  `;

  telemetryEl = document.getElementById('telemetry-rail')!;
  stageEl = document.getElementById('stage')!;
  footerEl = document.getElementById('footer-wrap')!;
  toastRootEl = document.getElementById('toast-root')!;
}

// Keyboard shortcuts: 1-4 in Stay Awake, Space in Time Stopper
window.addEventListener('keydown', (ev) => {
  const tag = (ev.target as HTMLElement | null)?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

  const s = client.state;
  const r = s.activeRound;
  if (!r || (s.phase !== 'PLAYING' && s.phase !== 'COUNTDOWN')) return;
  if (client.clockSync.serverNow() < r.startAtServerTs) return;

  if (r.gameId === 'stay-awake' && s.stayAwakeChoice === null) {
    const idx = Number(ev.key) - 1;
    if (idx >= 0 && idx <= 3) {
      ev.preventDefault();
      client.submitGameInput({ optionIndex: idx });
    }
  } else if (r.gameId === 'time-stopper' && s.timeStopperChoice === null && ev.code === 'Space') {
    ev.preventDefault();
    client.submitGameInput({ action: 'stop' });
  }
});

function getScreenKey(): string {
  const s = client.state;
  if (!s.roomCode || !s.phase) {
    return editingProfile ? 'onboarding' : 'home';
  }
  if (s.phase === 'LOBBY') return `lobby:${s.roomCode}`;
  if (s.phase === 'COUNTDOWN' || s.phase === 'PLAYING') {
    const r = s.activeRound;
    if (!r) return 'active:none';
    const waiting = client.clockSync.serverNow() < r.startAtServerTs;
    return waiting ? `countdown:${r.roundIndex}` : `play:${r.roundIndex}:${r.gameId}:${Boolean(r.publicData)}`;
  }
  if (s.phase === 'ROUND_RESULTS') return `results:${s.lastRoundResults?.roundIndex ?? 0}`;
  if (s.phase === 'PODIUM') return 'podium';
  return s.phase;
}

function updateTelemetry(): void {
  const s = client.state;
  const dotClass =
    s.connectionStatus === 'CONNECTED'
      ? 'live'
      : s.connectionStatus === 'RECONNECTING' || s.connectionStatus === 'CONNECTING'
        ? 'warn'
        : 'err';
  const offsetPrefix = s.clock.offsetMs >= 0 ? '+' : '';

  telemetryEl.innerHTML = `
    <span class="telem-item">
      <span class="status-dot ${dotClass}"></span>
      <strong>${esc(formatStatusLabel(s.connectionStatus))}</strong>
    </span>
    <span class="telem-sep"></span>
    <span class="telem-item">الاستجابة <strong class="mono"><bdi dir="ltr">${s.clock.medianRttMs} ms</bdi></strong></span>
    <span class="telem-sep"></span>
    <span class="telem-item">فارق الساعة <strong class="mono"><bdi dir="ltr">${offsetPrefix}${s.clock.offsetMs} ms</bdi></strong></span>
    ${
      s.roomCode
        ? `
      <span class="telem-sep"></span>
      <span class="telem-item">الغرفة <strong class="mono"><bdi dir="ltr">${esc(s.roomCode)}</bdi></strong></span>
      <span class="telem-sep"></span>
      <span class="telem-item">التسلسل <strong class="mono"><bdi dir="ltr">#${s.lastSeq}</bdi></strong></span>
      <span class="telem-sep"></span>
      <span class="telem-item">اللاعبون <strong class="mono"><bdi dir="ltr">${s.connectedCount}/${s.settings?.maxPlayers ?? 8}</bdi></strong></span>
    `
        : ''
    }
  `;
}

function updateFooter(): void {
  const s = client.state;
  footerEl.innerHTML = `
    ${benchOpen ? renderNetworkBenchDrawer() : ''}
    <div class="footer-bar">
      <span>محرك غرف جماعية فوري عبر <bdi dir="ltr">WebSocket</bdi></span>
      <button
        type="button"
        class="bench-toggle ${s.simulatedLagMs > 0 ? 'is-flagged' : ''}"
        id="btn-toggle-bench"
        aria-expanded="${benchOpen}"
      >
        ${icon('sliders')}
        <span>مختبر الشبكة${s.simulatedLagMs > 0 ? ` (<bdi dir="ltr">${s.simulatedLagMs} ms</bdi>)` : ''}</span>
        ${icon(benchOpen ? 'chevron-down' : 'chevron-up')}
      </button>
    </div>
  `;

  const toggleBtn = document.getElementById('btn-toggle-bench');
  if (toggleBtn) {
    toggleBtn.onclick = () => {
      benchOpen = !benchOpen;
      updateFooter();
    };
  }
  footerEl.querySelectorAll<HTMLButtonElement>('[data-lag]').forEach((btn) => {
    btn.onclick = () => client.setSimulatedLag(Number(btn.dataset.lag));
  });
  const dropBtn = document.getElementById('btn-drop-wifi');
  if (dropBtn) dropBtn.onclick = () => client.simulateNetworkDrop(3000);
}

function updateToast(): void {
  const t = client.state.toast;
  if (!t) {
    toastRootEl.innerHTML = '';
    return;
  }
  toastRootEl.innerHTML = `
    <div class="toast ${t.kind}" role="status">
      ${icon(t.kind === 'error' ? 'alert-circle' : t.kind === 'warn' ? 'wifi-off' : 'check')}
      <span>${esc(t.text)}</span>
    </div>
  `;
}

/** Surgical in-place updates during active rounds — zero full DOM replacement, zero flashing! */
function patchActiveRoundProgress(): void {
  const s = client.state;
  const doneEl = document.getElementById('live-done-count');
  if (doneEl) doneEl.innerHTML = `<bdi dir="ltr">${s.completedCount}/${s.playerCount}</bdi> أنهوا`;
  const subEl = document.getElementById('live-submitted-count');
  if (subEl) subEl.innerHTML = `<bdi dir="ltr">${s.completedCount} / ${s.playerCount}</bdi> أجابوا`;
}

function patchActiveRoundInput(): void {
  const s = client.state;
  const r = s.activeRound;
  if (!r) return;

  patchActiveRoundProgress();

  if (r.gameId === 'stay-awake' && s.stayAwakeChoice !== null) {
    const chosen = s.stayAwakeChoice.optionIndex;
    stageEl.querySelectorAll<HTMLButtonElement>('[data-option]').forEach((btn) => {
      const idx = Number(btn.dataset.option);
      btn.disabled = true;
      btn.classList.toggle('is-selected', idx === chosen);
      btn.classList.toggle('is-dim', idx !== chosen);
    });
    const lockSlot = document.getElementById('stay-awake-lock');
    if (lockSlot) {
      lockSlot.innerHTML = `<span class="lock-strip-ok">${icon('check')}<span>تم اعتماد إجابتك · زمن التفاعل العادل <strong class="mono"><bdi dir="ltr">${s.stayAwakeChoice.reactionMs} ms</bdi></strong></span></span>`;
    }
    return;
  }

  if (r.gameId === 'close-tabs') {
    const totalDistractors = Number(r.publicData?.totalDistractors ?? 5);
    const counterEl = document.getElementById('browser-counter');
    if (counterEl) {
      counterEl.innerHTML = `المغلقة <strong class="mono"><bdi dir="ltr">${s.closeTabsClosed.length}/${totalDistractors}</bdi></strong>${
        s.closeTabsWrong.length > 0 ? `<span class="err-count">${s.closeTabsWrong.length} خطأ</span>` : ''
      }`;
    }
    const statusNote = document.getElementById('browser-done-note');
    if (statusNote && s.closeTabsCompleted) {
      statusNote.textContent = ' — أغلقت كل التبويبات المشتّتة';
    }
    stageEl.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((btn) => {
      const tabId = Number(btn.dataset.tab);
      const closed = s.closeTabsClosed.includes(tabId);
      const wrong = s.closeTabsWrong.includes(tabId);
      btn.disabled = closed || wrong || s.closeTabsCompleted;
      btn.classList.toggle('is-closed', closed);
      btn.classList.toggle('is-wrong', wrong);
      const statusIconEl = btn.querySelector<HTMLElement>('[data-tab-status]');
      if (statusIconEl) {
        statusIconEl.innerHTML = icon(closed ? 'check' : wrong ? 'alert-circle' : 'x');
      }
    });
    return;
  }

  if (r.gameId === 'time-stopper' && s.timeStopperChoice !== null) {
    const choice = s.timeStopperChoice;
    const displayRemaining = -choice.signedDeltaMs;
    const readoutEl = document.getElementById('stopper-readout');
    if (readoutEl) {
      readoutEl.innerHTML = `<bdi dir="ltr">${formatStopperClock(displayRemaining)}</bdi> <span style="font-size:0.4em;color:var(--ink-3)">ث</span>`;
      readoutEl.classList.remove('is-near', 'is-exact', 'is-over');
      if (choice.absErrorMs <= 15) readoutEl.classList.add('is-exact');
      else if (choice.absErrorMs <= 350) readoutEl.classList.add('is-near');
      else readoutEl.classList.add('is-over');
    }
    updateStopperNeedle(choice.signedDeltaMs);
    const stopBtn = document.getElementById('btn-stop-timer') as HTMLButtonElement | null;
    if (stopBtn) {
      stopBtn.disabled = true;
      stopBtn.innerHTML = `${icon('check')}<span>تم الإيقاف</span>`;
    }
    const verdictEl = document.getElementById('stopper-verdict');
    if (verdictEl) {
      verdictEl.className = `stopper-verdict ${choice.absErrorMs <= 350 ? 'is-good' : ''}`;
      verdictEl.innerHTML = `${icon(choice.absErrorMs <= 350 ? 'check' : 'alert-circle')}<span>أوقفت العدّاد ${formatSignedError(choice.signedDeltaMs)}</span>`;
    }
  }
}

function updateStopperNeedle(signedDeltaMs: number): void {
  const needle = document.getElementById('stopper-needle') as HTMLElement | null;
  const track = document.getElementById('stopper-track') as HTMLElement | null;
  if (!needle || !track) return;
  const pct = Math.max(0, Math.min(1, (signedDeltaMs + 2000) / 4000));
  const px = Math.round(pct * track.clientWidth);
  needle.style.transform = `translateX(${px}px)`;
}

function renderStage(): void {
  const s = client.state;
  const me = s.players.find((p) => p.id === s.playerId);
  const isLeader = me?.isLeader ?? false;
  const screenKey = getScreenKey();
  const isScreenChange = screenKey !== lastScreenKey;
  lastScreenKey = screenKey;

  let stageHtml = '';
  if (!s.roomCode || !s.phase) {
    stageHtml = editingProfile ? renderOnboarding() : renderHome();
  } else if (s.phase === 'LOBBY') {
    stageHtml = renderLobby(isLeader);
  } else if (s.phase === 'COUNTDOWN' || s.phase === 'PLAYING') {
    stageHtml = renderActiveRound();
  } else if (s.phase === 'ROUND_RESULTS') {
    stageHtml = renderRoundResults();
  } else if (s.phase === 'PODIUM') {
    stageHtml = renderPodium(isLeader);
  }

  stageEl.innerHTML = stageHtml;
  if (isScreenChange) {
    stageEl.classList.remove('stage-enter');
    void stageEl.offsetWidth;
    stageEl.classList.add('stage-enter');
  }

  bindStageEvents();
  scheduleLiveTimers();
}

function handleUpdate(kind: UpdateKind): void {
  updateTelemetry();
  if (kind === 'toast') {
    updateToast();
    return;
  }
  if (kind === 'telemetry') {
    updateFooter();
    return;
  }
  if (kind === 'progress') {
    patchActiveRoundProgress();
    return;
  }
  if (kind === 'input') {
    patchActiveRoundInput();
    return;
  }
  updateFooter();
  updateToast();
  renderStage();
}

function renderNetworkBenchDrawer(): string {
  const s = client.state;
  return `
    <div class="bench-drawer" role="region" aria-label="مختبر الشبكة">
      <div class="bench-group">
        <span class="meta">محاكاة تأخير الشبكة</span>
        ${[0, 40, 200, 400]
          .map(
            (ms) =>
              `<button type="button" class="seg-btn mono ${s.simulatedLagMs === ms ? 'is-active' : ''}" data-lag="${ms}"><bdi dir="ltr">${ms} ms</bdi></button>`,
          )
          .join('')}
      </div>
      <div class="bench-group">
        <span class="meta">اختبار الثبات</span>
        <button type="button" class="btn btn-sm btn-danger-quiet" id="btn-drop-wifi">
          ${icon('wifi-off')}
          <span>قطع الاتصال 3 ثوانٍ</span>
        </button>
      </div>
    </div>
  `;
}

function renderUniversityCardsHtml(query: string): string {
  const q = query.trim();
  const list = q
    ? SAUDI_UNIVERSITIES.filter((u) => u.name.includes(q) || u.shortName.includes(q) || u.city.includes(q))
    : SAUDI_UNIVERSITIES;

  if (list.length === 0) {
    return `<p class="meta" style="grid-column: 1 / -1; padding: 16px 0">لا توجد جامعة مطابقة لبحثك</p>`;
  }

  return list
    .map((u) => {
      const selected = draftUniversityId === u.id;
      return `
        <button
          type="button"
          class="uni-card ${selected ? 'is-selected' : ''}"
          data-uni-id="${esc(u.id)}"
          aria-pressed="${selected}"
        >
          ${selected ? `<span class="uni-check" aria-hidden="true">${icon('check')}</span>` : ''}
          <span class="uni-logo-box">
            <img src="${esc(u.logo)}" alt="${esc(u.name)}" loading="lazy" />
          </span>
          <span class="uni-card-name">${esc(u.name)}</span>
          <span class="uni-card-city">${esc(u.city)}</span>
        </button>
      `;
    })
    .join('');
}

function renderOnboarding(): string {
  const canContinue = draftName.trim().length > 0 && Boolean(getUniversityById(draftUniversityId));
  return `
    <div class="onboard-wrap">
      <div class="onboard-head">
        <h1 class="page-title">اختر اسمك وجامعتك قبل الدخول</h1>
        <p class="subtext">يظهر شعار جامعتك بجانب اسمك في قاعة الانتظار وقائمة المتصدرين طوال المباراة</p>
      </div>

      <form id="form-onboard" class="panel field-stack">
        <div class="onboard-bar">
          <label class="field">
            <span class="field-label">اسمك في الساحة</span>
            <input
              id="onboard-name"
              class="input"
              required
              maxlength="24"
              placeholder="مثال: سالم"
              value="${esc(draftName)}"
            />
          </label>
          <label class="field">
            <span class="field-label">ابحث عن جامعتك</span>
            <input
              id="onboard-search"
              class="input"
              type="search"
              placeholder="الرياض، الملك سعود، البترول..."
              value="${esc(uniSearchQuery)}"
            />
          </label>
          <button
            id="btn-onboard-submit"
            type="submit"
            class="btn btn-primary"
            ${canContinue ? '' : 'disabled'}
          >
            <span>دخول الساحة</span>
            ${icon('arrow-right', 'icon icon-directional')}
          </button>
        </div>

        <div class="field">
          <span class="field-label">اختر من بين 15 جامعة سعودية</span>
          <div class="uni-grid" id="uni-grid">
            ${renderUniversityCardsHtml(uniSearchQuery)}
          </div>
        </div>
      </form>
    </div>
  `;
}

function renderHome(): string {
  const uni = getUniversityById(profileUniversityId);
  const games =
    client.state.availableGames.length > 0
      ? client.state.availableGames
      : [
          {
            id: 'time-stopper',
            name: 'موقف الوقت',
            description: 'أوقف العدّ التنازلي أقرب ما يمكن إلى 0.000 ثانية فور انطلاقه',
            defaultDurationMs: 8000,
            minPlayers: 1,
            maxPlayers: 8,
          },
          {
            id: 'stay-awake',
            name: 'اصحَ في المحاضرة',
            description: 'اختر التصرف الصحيح قبل انتهاء الوقت؛ سرعة الاستجابة العادلة تمنحك نقاطاً أعلى',
            defaultDurationMs: 7000,
            minPlayers: 1,
            maxPlayers: 8,
          },
          {
            id: 'close-tabs',
            name: 'أغلق التبويبات المشتّتة',
            description: 'أغلق التبويبات المشتّتة الخمسة وأبقِ تبويبات الجامعة uni.edu مفتوحة',
            defaultDurationMs: 8500,
            minPlayers: 1,
            maxPlayers: 8,
          },
        ];

  return `
    <div class="home-stack">
      <div class="home-split">
        <section class="home-lead">
          <div class="home-heading">
            <h1 class="page-title">جولات جماعية متزامنة لـ 8 مشاركين في غرفة واحدة</h1>
            <p class="subtext">
              ساعة موحّدة يديرها الخادم، وألعاب قصيرة متطابقة على كل جهاز، مع استعادة فورية لجلستك عند التحديث أو انقطاع الشبكة
            </p>
          </div>

          <div class="profile-strip">
            <div class="profile-identity">
              ${
                uni
                  ? `<span class="uni-badge"><img src="${esc(uni.logo)}" alt="${esc(uni.name)}" /></span>`
                  : ''
              }
              <div>
                <div style="font-weight:500"><bdi>${esc(profileName)}</bdi></div>
                <div class="meta">${uni ? esc(uni.name) : ''}</div>
              </div>
            </div>
            <button type="button" class="btn btn-sm btn-ghost" id="btn-edit-profile">تغيير الهوية</button>
          </div>

          <form id="form-join" class="panel join-panel field-stack">
            <label class="field">
              <span class="field-label">رمز الغرفة</span>
              <input id="join-code" class="input input-pin" dir="ltr" required maxlength="10" placeholder="ABC123" value="${esc(draftRoomCode)}" />
            </label>
            <button class="btn btn-primary btn-full" type="submit">
              <span>دخول الغرفة</span>
              ${icon('arrow-right', 'icon icon-directional')}
            </button>
          </form>

          <div class="game-index" aria-label="الألعاب المتاحة">
            <span class="meta">الألعاب المتاحة في المحرك</span>
            ${games
              .map(
                (g, idx) => `
              <div class="game-index-row">
                <span class="game-index-num mono">0${idx + 1}</span>
                <div>
                  <div class="game-index-name">${esc(g.name)}</div>
                  <div class="game-index-desc">${esc(g.description)}</div>
                </div>
                <span class="meta mono"><bdi dir="ltr">${(g.defaultDurationMs / 1000).toFixed(1)} s</bdi></span>
              </div>
            `,
              )
              .join('')}
          </div>
        </section>

        <aside class="panel host-panel">
          <div class="host-head">
            <h2 class="section-title">إنشاء غرفة جديدة</h2>
            <p class="meta">لا يملك أي متصفح الغرفة؛ حتى لو أغلق المنشئ صفحته تستمر الجولة وتنتقل القيادة تلقائياً</p>
          </div>

          <form id="form-create" class="field-stack">
            <div class="fixed-cap-box">
              <span>حد المشاركين في الغرفة</span>
              <strong class="mono">${FIXED_MAX_PLAYERS} مشاركين</strong>
            </div>

            <label class="slider-field">
              <div class="slider-head">
                <span class="field-label">عدد الجولات</span>
                <span class="slider-value mono" id="rounds-slider-value">${formatRoundsArabic(draftRounds)}</span>
              </div>
              <input
                id="create-rounds"
                class="range-slider"
                type="range"
                min="1"
                max="12"
                step="1"
                value="${draftRounds}"
              />
              <div class="range-ticks mono">
                <span>1</span>
                <span>3</span>
                <span>6</span>
                <span>9</span>
                <span>12</span>
              </div>
            </label>

            <div class="field">
              <span class="field-label">قائمة الألعاب</span>
              <div class="game-checklist">
                ${games
                  .map(
                    (g) => `
                  <label class="game-option">
                    <input type="checkbox" class="game-toggle" value="${esc(g.id)}" ${selectedGameIds.includes(g.id) ? 'checked' : ''} />
                    <div>
                      <div class="game-option-title">${esc(g.name)}</div>
                      <div class="game-option-desc">${esc(g.description)}</div>
                    </div>
                  </label>
                `,
                  )
                  .join('')}
              </div>
            </div>

            <button class="btn btn-secondary btn-full" type="submit">إنشاء الغرفة</button>
          </form>
        </aside>
      </div>

      <section class="panel uni-lb-panel" aria-label="ترتيب الجامعات حسب النقاط">
        <div class="uni-lb-head">
          <div>
            <h2 class="section-title">ترتيب الجامعات حسب النقاط</h2>
            <p class="meta">كل نقطة يكسبها لاعب في أي جولة تُضاف مباشرةً إلى رصيد جامعته</p>
          </div>
          <span class="meta">15 جامعة سعودية</span>
        </div>
        <table class="standings-table">
          <thead>
            <tr>
              <th style="width: 60px">المركز</th>
              <th>الجامعة</th>
              <th class="num-col">المشاركون</th>
              <th class="num-col">النقاط</th>
            </tr>
          </thead>
          <tbody id="uni-lb-body">
            ${renderUniversityLeaderboardRows()}
          </tbody>
        </table>
      </section>
    </div>
  `;
}

function renderLobby(isLeader: boolean): string {
  const s = client.state;
  const shareUrl = `${location.origin}${location.pathname}?room=${s.roomCode}`;
  const playlistNames = (s.settings?.gameIds ?? []).map(gameDisplayName).join('، ');

  return `
    <div class="lobby-layout">
      <aside class="panel pin-ticket">
        <div class="pin-block">
          <span class="meta">رمز الغرفة</span>
          <div class="pin-value mono"><bdi dir="ltr">${esc(s.roomCode ?? '')}</bdi></div>
        </div>

        <div class="room-facts">
          <div class="fact-row">
            <span>المتصلون</span>
            <span class="mono"><bdi dir="ltr">${s.connectedCount} / ${s.settings?.maxPlayers ?? 8}</bdi></span>
          </div>
          <div class="fact-row">
            <span>الجولات</span>
            <span class="mono">${s.settings?.totalRounds ?? 3}</span>
          </div>
          <div class="fact-row">
            <span>الألعاب</span>
            <span style="text-align:end">${esc(playlistNames)}</span>
          </div>
        </div>

        <div class="ticket-actions">
          ${
            isLeader
              ? `<button type="button" class="btn btn-accent btn-full" id="btn-start">
                   <span>بدء المباراة</span>
                   ${icon('arrow-right', 'icon icon-directional')}
                 </button>`
              : `<div class="meta" style="padding-block: 8px">بانتظار بدء المباراة من قائد الغرفة</div>`
          }
          <button type="button" class="btn btn-secondary btn-full" id="btn-copy-link" data-url="${esc(shareUrl)}">
            ${icon(copyFeedback ? 'check' : 'copy')}
            <span>${copyFeedback ? 'تم نسخ الرابط' : 'نسخ رابط الانضمام'}</span>
          </button>
          <button type="button" class="btn btn-ghost btn-full" id="btn-leave">
            ${icon('log-out', 'icon icon-directional')}
            <span>مغادرة الغرفة</span>
          </button>
        </div>
      </aside>

      <section class="panel roster-panel">
        <div class="roster-head">
          <div>
            <h2 class="section-title">قاعة الانتظار</h2>
            <p class="meta">يمكنك تحديث الصفحة بأمان؛ تعود جلستك تلقائياً بنفس الاسم والجامعة والنقاط دون تكرار</p>
          </div>
          <span class="meta mono">${s.connectedCount} متصل</span>
        </div>

        <div class="roster-grid">
          ${s.players
            .map((p) => {
              const uni = getUniversityById(p.universityId);
              return `
                <div class="roster-row ${p.id === s.playerId ? 'is-me' : ''} ${p.status === 'DISCONNECTED' ? 'is-offline' : ''}">
                  <div class="roster-name">
                    ${renderUniMini(p.universityId, p.avatarColor)}
                    <span><bdi>${esc(p.name)}</bdi>${p.id === s.playerId ? ' (أنت)' : ''}</span>
                  </div>
                  <div style="display:inline-flex;align-items:center;gap:6px">
                    ${uni ? `<span class="meta" style="font-size:12px">${esc(uni.shortName)}</span>` : ''}
                    ${p.status === 'DISCONNECTED' ? `<span class="meta">منقطع</span>` : ''}
                    ${p.isLeader ? `<span class="leader-icon" title="قائد الغرفة">${icon('crown')}</span>` : ''}
                  </div>
                </div>
              `;
            })
            .join('')}
        </div>
      </section>
    </div>
  `;
}

function renderActiveRound(): string {
  const s = client.state;
  const r = s.activeRound;
  if (!r) return '';

  const nowServer = client.clockSync.serverNow();
  const msToStart = r.startAtServerTs - nowServer;
  const isWaitingToStart = msToStart > 0;

  if (isWaitingToStart) {
    return `
      <div class="arena-wrap">
        <section class="panel countdown-stage">
          <span class="meta">الجولة <bdi dir="ltr">${r.roundIndex + 1}</bdi> من <bdi dir="ltr">${r.totalRounds}</bdi></span>
          <h1 class="section-title">${esc(r.gameName)}</h1>
          <div class="countdown-digit mono" id="live-countdown">${Math.max(1, Math.ceil(msToStart / 1000))}</div>
          <p class="meta">بداية متزامنة على كل الأجهزة (أقل استجابة <bdi dir="ltr" class="mono">${s.clock.minRttMs} ms</bdi>)</p>
        </section>
      </div>
    `;
  }

  const remainingMs = Math.max(0, r.endAtServerTs - nowServer);
  const initialScale = Math.max(0, Math.min(1, remainingMs / Math.max(1, r.durationMs)));
  let gameMomentHtml = '';

  if (r.gameId === 'time-stopper') {
    const targetMs = Number(r.publicData?.targetMs ?? 5000);
    const choice = s.timeStopperChoice;
    const elapsed = Math.max(0, nowServer - r.startAtServerTs);
    const displayRemaining = choice ? -choice.signedDeltaMs : targetMs - elapsed;

    gameMomentHtml = `
      <div class="stopper-stage">
        <p class="subtext">أوقف العدّ التنازلي أقرب ما يمكن إلى <strong class="mono"><bdi dir="ltr">0.000</bdi></strong> ثانية</p>

        <div class="stopper-readout mono ${
          choice
            ? choice.absErrorMs <= 15
              ? 'is-exact'
              : choice.absErrorMs <= 350
                ? 'is-near'
                : 'is-over'
            : ''
        }" id="stopper-readout"><bdi dir="ltr">${formatStopperClock(displayRemaining)}</bdi> <span style="font-size:0.4em;color:var(--ink-3)">ث</span></div>

        <div class="stopper-ruler">
          <div class="ruler-track" id="stopper-track">
            <div class="ruler-zero-zone" aria-hidden="true"></div>
            <div class="ruler-zero-line" aria-hidden="true"></div>
            <div class="ruler-needle" id="stopper-needle"></div>
          </div>
          <div class="ruler-labels" dir="ltr">
            <span>مبكر 2.0 ث</span>
            <strong>الهدف 0.000 ث</strong>
            <span>متأخر 2.0 ث</span>
          </div>
        </div>

        <button
          type="button"
          class="btn btn-accent stopper-btn"
          id="btn-stop-timer"
          ${choice ? 'disabled' : ''}
        >
          ${
            choice
              ? `${icon('check')}<span>تم الإيقاف</span>`
              : `<span>أوقف عند 0.000</span><span class="pad-keycap"><bdi dir="ltr">Space</bdi></span>`
          }
        </button>

        <div class="stopper-verdict ${choice && choice.absErrorMs <= 350 ? 'is-good' : ''}" id="stopper-verdict">
          ${
            choice
              ? `${icon(choice.absErrorMs <= 350 ? 'check' : 'alert-circle')}<span>أوقفت العدّاد ${formatSignedError(choice.signedDeltaMs)}</span>`
              : `<span class="meta">يبدأ من <bdi dir="ltr" class="mono">${(targetMs / 1000).toFixed(1)} s</bdi> · الخادم يعوّض تأخير الشبكة تلقائياً</span>`
          }
        </div>
      </div>
    `;
  } else if (r.gameId === 'stay-awake') {
    const prompt = String(r.publicData?.prompt ?? 'جارٍ تحميل الجولة');
    const options = Array.isArray(r.publicData?.options) ? (r.publicData.options as string[]) : [];
    const choice = s.stayAwakeChoice;

    gameMomentHtml = `
      <div class="prompt-card">${esc(prompt)}</div>
      <div class="answer-grid">
        ${options
          .map((opt, idx) => {
            const isSelected = choice?.optionIndex === idx;
            const isDim = choice !== null && !isSelected;
            return `
              <button
                type="button"
                class="answer-pad pad-${idx % 4} ${isSelected ? 'is-selected' : ''} ${isDim ? 'is-dim' : ''}"
                data-option="${idx}"
                ${choice !== null ? 'disabled' : ''}
              >
                <span class="pad-keycap">${idx + 1}</span>
                <span>${esc(opt)}</span>
              </button>
            `;
          })
          .join('')}
      </div>
      <div class="lock-strip">
        <div id="stay-awake-lock">
          ${
            choice
              ? `<span class="lock-strip-ok">${icon('check')}<span>تم اعتماد إجابتك · زمن التفاعل العادل <strong class="mono"><bdi dir="ltr">${choice.reactionMs} ms</bdi></strong></span></span>`
              : `<span class="meta">اضغط المفاتيح <kbd class="keycap">1</kbd> إلى <kbd class="keycap">4</kbd> أو اختر إجابة</span>`
          }
        </div>
        <span class="meta mono" id="live-submitted-count"><bdi dir="ltr">${s.completedCount} / ${s.playerCount}</bdi> أجابوا</span>
      </div>
    `;
  } else if (r.gameId === 'close-tabs') {
    const tabs = Array.isArray(r.publicData?.tabs)
      ? (r.publicData.tabs as { id: number; title: string; domain: string; icon: string }[])
      : [];
    const totalDistractors = Number(r.publicData?.totalDistractors ?? 5);

    gameMomentHtml = `
      <div class="browser-frame">
        <div class="browser-chrome">
          <div class="window-dots" aria-hidden="true"><span></span><span></span><span></span></div>
          <div class="browser-url mono" dir="ltr">
            ${icon('globe')}
            <span>portal.uni.edu/lecture-09</span>
          </div>
          <div class="browser-counter" id="browser-counter">
            المغلقة <strong class="mono"><bdi dir="ltr">${s.closeTabsClosed.length}/${totalDistractors}</bdi></strong>
            ${s.closeTabsWrong.length > 0 ? `<span class="err-count">${s.closeTabsWrong.length} خطأ</span>` : ''}
          </div>
        </div>

        <div class="browser-body">
          <p class="browser-instruction">
            أغلق التبويبات المشتّتة الـ ${totalDistractors} وأبقِ تبويبات <code dir="ltr">uni.edu</code> الدراسية مفتوحة<span id="browser-done-note">${
              s.closeTabsCompleted ? ' — أغلقت كل التبويبات المشتّتة' : ''
            }</span>
          </p>
          <div class="tabs-grid">
            ${tabs
              .map((t) => {
                const closed = s.closeTabsClosed.includes(t.id);
                const wrong = s.closeTabsWrong.includes(t.id);
                return `
                  <button
                    type="button"
                    class="browser-tab ${closed ? 'is-closed' : ''} ${wrong ? 'is-wrong' : ''}"
                    data-tab="${t.id}"
                    ${closed || wrong || s.closeTabsCompleted ? 'disabled' : ''}
                  >
                    <div class="tab-head">
                      ${icon(t.icon)}
                      <span data-tab-status>${icon(closed ? 'check' : wrong ? 'alert-circle' : 'x')}</span>
                    </div>
                    <div class="tab-title">${esc(t.title)}</div>
                    <div class="tab-domain mono"><bdi dir="ltr">${esc(t.domain)}</bdi></div>
                  </button>
                `;
              })
              .join('')}
          </div>
        </div>
      </div>
    `;
  } else {
    gameMomentHtml = `<p class="subtext">لعبة غير مدعومة: <bdi dir="ltr">${esc(r.gameId)}</bdi></p>`;
  }

  return `
    <div class="arena-wrap">
      <section class="panel">
        <div class="arena-header">
          <div class="arena-round-meta">
            <span class="meta">الجولة <bdi dir="ltr">${r.roundIndex + 1}</bdi> من <bdi dir="ltr">${r.totalRounds}</bdi></span>
            <h1 class="section-title">${esc(r.gameName)}</h1>
          </div>
          <div class="arena-clock-group">
            <span class="meta" id="live-done-count"><bdi dir="ltr">${s.completedCount}/${s.playerCount}</bdi> أنهوا</span>
            <span class="arena-clock mono ${remainingMs <= 2000 ? 'urgent' : ''}" id="live-remaining"><bdi dir="ltr">${formatClock(remainingMs)}</bdi></span>
          </div>
        </div>

        <div class="time-rail" style="margin: 16px 0 20px">
          <div class="time-rail-fill" id="live-timer-bar" style="transform: scaleX(${initialScale})"></div>
        </div>

        ${gameMomentHtml}
      </section>
    </div>
  `;
}

function renderStandingsTable(entries: LeaderboardEntry[], myPlayerId: string | null): string {
  const maxScore = Math.max(1, entries[0]?.score ?? 1);
  return `
    <table class="standings-table">
      <thead>
        <tr>
          <th style="width: 60px">المركز</th>
          <th>اللاعب</th>
          <th class="num-col">الجولة</th>
          <th class="num-col">المجموع</th>
        </tr>
      </thead>
      <tbody>
        ${entries
          .map((e) => {
            const pct = Math.max(4, Math.round((e.score / maxScore) * 100));
            const uni = getUniversityById(e.universityId);
            return `
              <tr class="${e.playerId === myPlayerId ? 'is-me' : ''}">
                <td class="mono"><bdi dir="ltr">#${e.rank}</bdi></td>
                <td>
                  <span style="display:inline-flex;align-items:center;gap:8px">
                    ${renderUniMini(e.universityId, e.avatarColor)}
                    <bdi>${esc(e.name)}</bdi>
                    ${uni ? `<span class="meta">${esc(uni.shortName)}</span>` : ''}
                    ${e.streak >= 2 ? `<span class="meta">سلسلة ${e.streak}</span>` : ''}
                  </span>
                </td>
                <td class="num-col mono" style="color:var(--ok)"><bdi dir="ltr">+${e.roundPoints}</bdi></td>
                <td class="num-col mono">
                  <span class="score-bar-track" aria-hidden="true">
                    <span class="score-bar-fill" style="display:block;width:${pct}%"></span>
                  </span>
                  <strong>${e.score}</strong>
                </td>
              </tr>
            `;
          })
          .join('')}
      </tbody>
    </table>
  `;
}

function renderRoundResults(): string {
  const s = client.state;
  const res = s.lastRoundResults;
  const personal = s.personalResult;

  let revealHead = 'انتهت الجولة';
  let revealBody = '';
  if (res?.gameId === 'stay-awake') {
    revealHead = String(res.reveal.correctText ?? '');
    revealBody = esc(String(res.reveal.explanation ?? ''));
  } else if (res?.gameId === 'time-stopper') {
    const targetSec = Number(res.reveal.targetSeconds ?? 5).toFixed(2);
    revealHead = `الهدف 0.000 ثانية (عدّاد ${targetSec} ثانية)`;
    const signed = personal?.details?.signedDeltaMs;
    revealBody =
      typeof signed === 'number'
        ? `توقّفك كان ${formatSignedError(signed)}`
        : 'الأقرب إلى الصفر بعد تعويض تأخير الشبكة يحصد حتى 1000 نقطة';
  } else {
    revealHead = 'تم فرز التبويبات المشتّتة';
    revealBody = 'تُحسب النقاط وفق عدد التبويبات المغلقة وسرعة الإنجاز، مع خصم عند إغلاق تبويب دراسي';
  }

  return `
    <div class="results-layout">
      <div class="results-side">
        <section class="panel">
          <span class="meta">ملخص الجولة ${(res?.roundIndex ?? 0) + 1}</span>
          <h1 class="section-title" style="margin-top:4px">نتيجتك</h1>
          ${
            personal
              ? `
            <div class="stat-grid">
              <div class="stat-box">
                <span class="meta">نقاط الجولة</span>
                <span class="stat-figure is-accent mono"><bdi dir="ltr">+${personal.roundPoints}</bdi></span>
              </div>
              <div class="stat-box">
                <span class="meta">المركز</span>
                <span class="stat-figure mono"><bdi dir="ltr">#${personal.rank}</bdi></span>
                <span class="meta">من ${personal.totalPlayers}</span>
              </div>
              <div class="stat-box">
                <span class="meta">المجموع</span>
                <span class="stat-figure mono">${personal.totalScore}</span>
              </div>
              <div class="stat-box">
                <span class="meta">السلسلة</span>
                <span class="stat-figure mono">${personal.streak}</span>
              </div>
            </div>
          `
              : `<p class="meta" style="margin-top:12px">جارٍ تحميل تفصيل نتيجتك</p>`
          }
        </section>

        <section class="panel reveal-box">
          <span class="meta">تفصيل الجولة</span>
          <div class="reveal-answer">${esc(revealHead)}</div>
          <p class="subtext" style="font-size:15px">${revealBody}</p>
        </section>
      </div>

      <section class="panel">
        <div class="roster-head">
          <h2 class="section-title">قائمة المتصدرين</h2>
          <span class="meta">${res?.totalPlayers ?? s.playerCount} لاعب</span>
        </div>
        ${renderStandingsTable(s.topLeaderboard, s.playerId)}
      </section>
    </div>
  `;
}

function renderPodium(isLeader: boolean): string {
  const s = client.state;
  const p1 = s.podium[0];
  const p2 = s.podium[1];
  const p3 = s.podium[2];

  const renderSlot = (entry: LeaderboardEntry | undefined, place: 1 | 2 | 3) => {
    const uni = entry ? getUniversityById(entry.universityId) : undefined;
    return `
      <div class="podium-card place-${place} ${entry ? '' : 'is-empty'}">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <span class="podium-rank mono">0${place}</span>
          ${place === 1 && entry ? `<span style="color:var(--accent)">${icon('crown')}</span>` : ''}
        </div>
        <div>
          <div style="display:flex;align-items:center;gap:8px">
            ${entry ? renderUniMini(entry.universityId, entry.avatarColor) : ''}
            <div class="podium-name">${entry ? `<bdi>${esc(entry.name)}</bdi>` : '—'}</div>
          </div>
          ${uni ? `<div class="meta" style="margin-top:2px">${esc(uni.shortName)}</div>` : ''}
          <div class="podium-score mono" style="margin-top:6px">${entry ? `${entry.score} نقطة` : '0 نقطة'}</div>
        </div>
      </div>
    `;
  };

  return `
    <div class="podium-layout">
      <div class="podium-header">
        <div>
          <span class="meta">انتهت المباراة · ${s.playerCount} لاعب</span>
          <h1 class="page-title" style="margin-top:4px">منصة التتويج</h1>
        </div>
        <div class="podium-actions">
          ${
            isLeader
              ? `<button type="button" class="btn btn-primary" id="btn-play-again">
                   ${icon('rotate-ccw')}
                   <span>جولة جديدة</span>
                 </button>`
              : `<span class="meta">بانتظار قائد الغرفة لإعادة البدء</span>`
          }
          <button type="button" class="btn btn-ghost" id="btn-leave">
            ${icon('log-out', 'icon icon-directional')}
            <span>مغادرة</span>
          </button>
        </div>
      </div>

      <div class="podium-steps">
        ${renderSlot(p2, 2)}
        ${renderSlot(p1, 1)}
        ${renderSlot(p3, 3)}
      </div>

      <section class="panel">
        <h2 class="card-title">الترتيب النهائي</h2>
        ${renderStandingsTable(s.topLeaderboard, s.playerId)}
      </section>
    </div>
  `;
}

function updateOnboardSubmitState(): void {
  const submitBtn = document.getElementById('btn-onboard-submit') as HTMLButtonElement | null;
  if (!submitBtn) return;
  const ready = draftName.trim().length > 0 && Boolean(getUniversityById(draftUniversityId));
  submitBtn.disabled = !ready;
}

function bindUniGridEvents(): void {
  const grid = document.getElementById('uni-grid');
  if (!grid) return;
  grid.querySelectorAll<HTMLButtonElement>('[data-uni-id]').forEach((btn) => {
    btn.onclick = () => {
      draftUniversityId = btn.dataset.uniId ?? '';
      grid.innerHTML = renderUniversityCardsHtml(uniSearchQuery);
      bindUniGridEvents();
      updateOnboardSubmitState();
    };
  });
}

function bindStageEvents(): void {
  // Pre-entry profile onboarding events
  const formOnboard = document.getElementById('form-onboard') as HTMLFormElement | null;
  if (formOnboard) {
    const nameInput = document.getElementById('onboard-name') as HTMLInputElement;
    const searchInput = document.getElementById('onboard-search') as HTMLInputElement;

    nameInput.oninput = () => {
      draftName = nameInput.value;
      updateOnboardSubmitState();
    };

    searchInput.oninput = () => {
      uniSearchQuery = searchInput.value;
      const grid = document.getElementById('uni-grid');
      if (grid) {
        grid.innerHTML = renderUniversityCardsHtml(uniSearchQuery);
        bindUniGridEvents();
      }
    };

    bindUniGridEvents();

    formOnboard.onsubmit = (e) => {
      e.preventDefault();
      const cleanName = draftName.trim();
      if (!cleanName || !getUniversityById(draftUniversityId)) return;
      profileName = cleanName;
      profileUniversityId = draftUniversityId;
      editingProfile = false;
      localStorage.setItem('pulsearena_name', profileName);
      localStorage.setItem('pulsearena_uni', profileUniversityId);
      renderStage();
    };
    return;
  }

  const editProfileBtn = document.getElementById('btn-edit-profile');
  if (editProfileBtn) {
    editProfileBtn.onclick = () => {
      draftName = profileName;
      draftUniversityId = profileUniversityId;
      uniSearchQuery = '';
      editingProfile = true;
      renderStage();
    };
  }

  const formJoin = document.getElementById('form-join') as HTMLFormElement | null;
  if (formJoin) {
    formJoin.onsubmit = (e) => {
      e.preventDefault();
      const code = (document.getElementById('join-code') as HTMLInputElement).value.trim().toUpperCase();
      if (!profileName || !code) return;
      draftRoomCode = code;
      client.joinRoom(code, profileName, profileUniversityId);
    };
  }

  const formCreate = document.getElementById('form-create') as HTMLFormElement | null;
  if (formCreate) {
    const roundsSlider = document.getElementById('create-rounds') as HTMLInputElement | null;
    const roundsLabel = document.getElementById('rounds-slider-value');
    if (roundsSlider && roundsLabel) {
      roundsSlider.oninput = () => {
        draftRounds = Number(roundsSlider.value) || 3;
        roundsLabel.textContent = formatRoundsArabic(draftRounds);
      };
    }

    formCreate.onsubmit = (e) => {
      e.preventDefault();
      const totalRounds = Number(roundsSlider?.value) || 3;
      const checked = Array.from(document.querySelectorAll<HTMLInputElement>('.game-toggle:checked')).map(
        (el) => el.value,
      );
      if (!profileName) return;
      draftRounds = totalRounds;
      selectedGameIds = checked.length > 0 ? checked : ['time-stopper', 'stay-awake', 'close-tabs'];
      client.createRoom(
        profileName,
        { maxPlayers: FIXED_MAX_PLAYERS, totalRounds, gameIds: selectedGameIds },
        profileUniversityId,
      );
    };
  }

  if (document.getElementById('uni-lb-body')) {
    void fetchUniversityLeaderboard();
  }

  const startBtn = document.getElementById('btn-start');
  if (startBtn) startBtn.onclick = () => client.startGame();

  const playAgainBtn = document.getElementById('btn-play-again');
  if (playAgainBtn) playAgainBtn.onclick = () => client.playAgain();

  const leaveBtn = document.getElementById('btn-leave');
  if (leaveBtn) leaveBtn.onclick = () => client.leaveRoom();

  const copyBtn = document.getElementById('btn-copy-link') as HTMLButtonElement | null;
  if (copyBtn) {
    copyBtn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(copyBtn.dataset.url ?? location.href);
        copyFeedback = true;
        renderStage();
        setTimeout(() => {
          copyFeedback = false;
          if (client.state.phase === 'LOBBY') renderStage();
        }, 1600);
      } catch {
        // ignore clipboard errors
      }
    };
  }

  const stopBtn = document.getElementById('btn-stop-timer');
  if (stopBtn) {
    stopBtn.onclick = () => {
      client.submitGameInput({ action: 'stop' });
    };
  }

  stageEl.querySelectorAll<HTMLButtonElement>('[data-option]').forEach((btn) => {
    btn.onclick = () => {
      client.submitGameInput({ optionIndex: Number(btn.dataset.option) });
    };
  });

  stageEl.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((btn) => {
    btn.onclick = () => {
      client.submitGameInput({ tabId: Number(btn.dataset.tab) });
    };
  });
}

function scheduleLiveTimers(): void {
  cancelAnimationFrame(rafHandle);
  const s = client.state;
  const r = s.activeRound;
  if (!r || (s.phase !== 'COUNTDOWN' && s.phase !== 'PLAYING')) return;

  const tick = () => {
    const nowServer = client.clockSync.serverNow();
    const countdownEl = document.getElementById('live-countdown');

    if (countdownEl) {
      const msToStart = r.startAtServerTs - nowServer;
      if (msToStart <= 0) {
        renderStage();
        return;
      }
      countdownEl.textContent = String(Math.max(1, Math.ceil(msToStart / 1000)));
      rafHandle = requestAnimationFrame(tick);
      return;
    }

    const remEl = document.getElementById('live-remaining');
    const barEl = document.getElementById('live-timer-bar') as HTMLElement | null;
    const remaining = Math.max(0, r.endAtServerTs - nowServer);

    if (remEl && barEl) {
      remEl.innerHTML = `<bdi dir="ltr">${formatClock(remaining)}</bdi>`;
      remEl.classList.toggle('urgent', remaining <= 2000);
      const scale = Math.max(0, Math.min(1, remaining / Math.max(1, r.durationMs)));
      barEl.style.transform = `scaleX(${scale})`;
    }

    if (r.gameId === 'time-stopper') {
      const targetMs = Number(r.publicData?.targetMs ?? 5000);
      const choice = client.state.timeStopperChoice;
      if (choice) {
        updateStopperNeedle(choice.signedDeltaMs);
      } else {
        const elapsed = Math.max(0, nowServer - r.startAtServerTs);
        const signedDelta = elapsed - targetMs;
        const stopperRem = targetMs - elapsed;
        const readoutEl = document.getElementById('stopper-readout');
        if (readoutEl) {
          readoutEl.innerHTML = `<bdi dir="ltr">${formatStopperClock(stopperRem)}</bdi> <span style="font-size:0.4em;color:var(--ink-3)">ث</span>`;
          readoutEl.classList.toggle('is-near', Math.abs(stopperRem) <= 500 && stopperRem >= 0);
          readoutEl.classList.toggle('is-over', stopperRem < 0);
        }
        updateStopperNeedle(signedDelta);
      }
    }

    if (remaining > 0) {
      rafHandle = requestAnimationFrame(tick);
    }
  };

  rafHandle = requestAnimationFrame(tick);
}

mountShell();
client.subscribe(handleUpdate);
handleUpdate('full');
client.connect();
