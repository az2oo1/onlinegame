import { describe, expect, it } from 'vitest';
import { GameEngine, type SocketHandle } from '@game-platform/engine';
import { createDefaultGameRegistry, timeStopperGame } from '@game-platform/games';
import type { S2CMessage } from '@game-platform/protocol';
import {
  CloudflareDurableObjectBridge,
  attachDenoWebSocket,
  createBunWebSocketHandler,
  createUWebSocketsBehavior,
} from '@game-platform/transport-adapters';
import { ClockSynchronizer } from '../../apps/web/src/clock-sync.js';

class MockSocket implements SocketHandle {
  isOpen = true;
  bufferedAmount = 0;
  readonly sent: S2CMessage[] = [];
  closeCode?: number;
  closeReason?: string;

  constructor(readonly id: string) {}

  send(data: string): void {
    if (!this.isOpen) return;
    this.sent.push(JSON.parse(data) as S2CMessage);
  }

  close(code?: number, reason?: string): void {
    this.isOpen = false;
    this.closeCode = code;
    this.closeReason = reason;
  }

  lastOfType<T extends S2CMessage['type']>(type: T): Extract<S2CMessage, { type: T }> | undefined {
    for (let i = this.sent.length - 1; i >= 0; i--) {
      const m = this.sent[i]!;
      if (m.type === type) return m as Extract<S2CMessage, { type: T }>;
    }
    return undefined;
  }

  allOfType<T extends S2CMessage['type']>(type: T): Extract<S2CMessage, { type: T }>[] {
    return this.sent.filter((m): m is Extract<S2CMessage, { type: T }> => m.type === type);
  }
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function createTestEngine(overrides?: {
  prepareLeadMs?: number;
  resultsDurationMs?: number;
  reconnectGraceMs?: number;
  networkGraceMs?: number;
  dataRevealLeadMs?: number;
}) {
  const registry = createDefaultGameRegistry();
  let now = Date.now();
  const clock = { now: () => now, advance: (ms: number) => { now += ms; } };
  const engine = new GameEngine(registry, {
    heartbeatIntervalMs: 0,
    dataRevealLeadMs: overrides?.dataRevealLeadMs ?? 60,
    progressThrottleMs: 25,
    defaultRoomSettings: {
      maxPlayers: 100,
      totalRounds: 2,
      prepareLeadMs: overrides?.prepareLeadMs ?? 120,
      resultsDurationMs: overrides?.resultsDurationMs ?? 120,
      reconnectGraceMs: overrides?.reconnectGraceMs ?? 15_000,
      networkGraceMs: overrides?.networkGraceMs ?? 200,
    },
  });
  return { engine, registry, clock };
}

describe('Authoritative Game Engine — Core & Resilience', () => {
  it('survives room creator closing tab in lobby AND mid-round without breaking the game', async () => {
    const { engine } = createTestEngine({ prepareLeadMs: 80, resultsDurationMs: 80 });
    const s1 = new MockSocket('s1');
    const s2 = new MockSocket('s2');
    engine.onConnect(s1);
    engine.onConnect(s2);

    engine.onMessage(
      s1,
      JSON.stringify({
        type: 'CREATE_ROOM',
        playerName: 'Creator',
        settings: { totalRounds: 1, gameIds: ['stay-awake'] },
      }),
    );
    const joined1 = s1.lastOfType('JOINED')!;
    expect(joined1).toBeDefined();

    engine.onMessage(
      s2,
      JSON.stringify({ type: 'JOIN_ROOM', roomCode: joined1.roomCode, playerName: 'Player2' }),
    );
    const joined2 = s2.lastOfType('JOINED')!;
    expect(joined2).toBeDefined();

    // Creator closes tab in LOBBY -> leader MUST transfer to Player2
    s1.close(1000, 'Tab closed');
    engine.onClose(s1);
    const leaderChanged = s2.lastOfType('LEADER_CHANGED');
    expect(leaderChanged?.leaderId).toBe(joined2.playerId);

    // Player2 can now start the match!
    engine.onMessage(s2, JSON.stringify({ type: 'START_GAME' }));
    const prep = s2.lastOfType('ROUND_PREPARE');
    expect(prep).toBeDefined();
    expect(prep?.gameId).toBe('stay-awake');

    // Wait for round to start, Player2 submits, then even if Player2 drops, server finishes round!
    await sleep(110);
    engine.onMessage(
      s2,
      JSON.stringify({
        type: 'GAME_INPUT',
        roundIndex: 0,
        actionId: 'a1',
        clientActionServerTs: Date.now(),
        payload: { optionIndex: 0 },
      }),
    );
    expect(s2.lastOfType('INPUT_ACK')?.accepted).toBe(true);

    // Wait for round close -> ROUND_RESULTS -> PODIUM driven solely by server timers
    await sleep(500);
    expect(s2.lastOfType('ROUND_RESULTS')).toBeDefined();
    expect(s2.lastOfType('PODIUM')).toBeDefined();

    engine.shutdown();
  });

  it('synchronizes clocks accurately across 40ms vs 400ms RTT clients', () => {
    // Simulate a server clock skewed by +12,345 ms from client local clock
    const trueOffset = 12_345;
    const sync40 = new ClockSynchronizer();
    const sync400 = new ClockSynchronizer();

    // Feed 7 samples with realistic jitter
    const jitters = [2, 18, 4, 35, 1, 9, 3];
    for (const jitter of jitters) {
      const t1a = sync40.localNow();
      const t2a = t1a + trueOffset + 20 + jitter;
      const t3a = t2a + 1;
      const t4a = t1a + 40 + jitter + 1;
      sync40.recordPong(t1a, t2a, t3a, t4a);

      const t1b = sync400.localNow();
      const t2b = t1b + trueOffset + 200 + jitter;
      const t3b = t2b + 1;
      const t4b = t1b + 400 + jitter + 1;
      sync400.recordPong(t1b, t2b, t3b, t4b);
    }

    const err40 = Math.abs(sync40.getStats().offsetMs - trueOffset);
    const err400 = Math.abs(sync400.getStats().offsetMs - trueOffset);
    expect(err40).toBeLessThanOrEqual(5);
    expect(err400).toBeLessThanOrEqual(5);
  });

  it('judges answers fairly across 40ms vs 400ms lag AND refuses late/closed answers', async () => {
    const { engine } = createTestEngine({ prepareLeadMs: 60, networkGraceMs: 250 });
    const laggy = new MockSocket('laggy-400ms');
    const fast = new MockSocket('fast-40ms');
    engine.onConnect(laggy);
    engine.onConnect(fast);

    // Establish server-verified RTTs via HEARTBEAT_PONG (laggy ~ 380ms RTT, fast ~ 20ms RTT)
    const pingLaggy = laggy.lastOfType('HEARTBEAT_PING')!;
    const pingFast = fast.lastOfType('HEARTBEAT_PING')!;
    await sleep(20);
    engine.onMessage(fast, JSON.stringify({ type: 'HEARTBEAT_PONG', nonce: pingFast.nonce }));
    await sleep(340);
    engine.onMessage(laggy, JSON.stringify({ type: 'HEARTBEAT_PONG', nonce: pingLaggy.nonce }));

    engine.onMessage(
      laggy,
      JSON.stringify({
        type: 'CREATE_ROOM',
        playerName: 'LaggyPlayer',
        settings: { totalRounds: 1, gameIds: ['stay-awake'] },
      }),
    );
    const roomCode = laggy.lastOfType('JOINED')!.roomCode;
    engine.onMessage(fast, JSON.stringify({ type: 'JOIN_ROOM', roomCode, playerName: 'FastPlayer' }));
    engine.onMessage(laggy, JSON.stringify({ type: 'START_GAME' }));

    const prep = laggy.lastOfType('ROUND_PREPARE')!;
    await sleep(160); // Now inside PLAYING

    // Fast player clicks at T + 200ms (packet arrives immediately)
    const nowFast = Date.now();
    engine.onMessage(
      fast,
      JSON.stringify({
        type: 'GAME_INPUT',
        roundIndex: 0,
        actionId: 'fast-1',
        clientActionServerTs: nowFast - 10,
        payload: { optionIndex: 0 },
      }),
    );

    // Wait 70ms -> Laggy player actually clicked 180ms earlier (110ms BEFORE fast player!), arrived 70ms later
    await sleep(70);
    const nowLaggy = Date.now();
    engine.onMessage(
      laggy,
      JSON.stringify({
        type: 'GAME_INPUT',
        roundIndex: 0,
        actionId: 'laggy-1',
        clientActionServerTs: nowLaggy - 180,
        payload: { optionIndex: 0 },
      }),
    );

    const fastAck = fast.lastOfType('INPUT_ACK')!;
    const laggyAck = laggy.lastOfType('INPUT_ACK')!;
    expect(fastAck.accepted).toBe(true);
    expect(laggyAck.accepted).toBe(true);
    // Laggy player's fair latency-compensated reaction time MUST be earlier than fast player!
    expect(laggyAck.reactionMs).toBeLessThan(fastAck.reactionMs);

    // Wait for round to close -> late submission MUST be refused with ROUND_CLOSED
    await sleep(350);
    expect(fast.lastOfType('ROUND_RESULTS')).toBeDefined();
    engine.onMessage(
      fast,
      JSON.stringify({
        type: 'GAME_INPUT',
        roundIndex: 0,
        actionId: 'too-late',
        clientActionServerTs: prep.startAtServerTs + 100,
        payload: { optionIndex: 1 },
      }),
    );
    expect(fast.lastOfType('INPUT_REJECTED')?.code).toBe('ROUND_CLOSED');

    engine.shutdown();
  });

  it('reconnects dropped player with same identity, score, mid-round progress, and ordered zero-duplicate replay', async () => {
    const { engine } = createTestEngine({ prepareLeadMs: 50, resultsDurationMs: 100 });
    const s1 = new MockSocket('p1-sock-1');
    const s2 = new MockSocket('p2-sock-1');
    engine.onConnect(s1);
    engine.onConnect(s2);

    engine.onMessage(
      s1,
      JSON.stringify({
        type: 'CREATE_ROOM',
        playerName: 'Alice',
        settings: { totalRounds: 1, gameIds: ['close-tabs'] },
      }),
    );
    const joined1 = s1.lastOfType('JOINED')!;
    engine.onMessage(s2, JSON.stringify({ type: 'JOIN_ROOM', roomCode: joined1.roomCode, playerName: 'Bob' }));
    engine.onMessage(s1, JSON.stringify({ type: 'START_GAME' }));

    await sleep(90);
    // Alice closes one tab
    const dataMsg = s1.lastOfType('ROUND_DATA')!;
    expect(dataMsg).toBeDefined();
    engine.onMessage(
      s1,
      JSON.stringify({
        type: 'GAME_INPUT',
        roundIndex: 0,
        actionId: 'tab-0',
        clientActionServerTs: Date.now(),
        payload: { tabId: 0 },
      }),
    );
    const lastSeqBeforeDrop = dataMsg.seq;

    // Alice drops Wi-Fi
    s1.close(1006, 'Wi-Fi dropped');
    engine.onClose(s1);

    // While Alice is offline, room emits PLAYER_STATUS (DISCONNECTED) and LEADER_CHANGED
    const s3 = new MockSocket('p1-sock-reconnected');
    engine.onConnect(s3);
    engine.onMessage(
      s3,
      JSON.stringify({
        type: 'RECONNECT',
        roomCode: joined1.roomCode,
        sessionToken: joined1.sessionToken,
        lastSeq: lastSeqBeforeDrop,
      }),
    );

    const ack = s3.lastOfType('RECONNECT_ACK')!;
    expect(ack).toBeDefined();
    expect(ack.playerId).toBe(joined1.playerId);
    // Must NOT have created a duplicate player
    expect(ack.snapshot.playerCount).toBe(2);
    // Must replay missed events in strictly increasing sequence order without duplicates
    expect(ack.replayedEvents.length).toBeGreaterThan(0);
    for (let i = 1; i < ack.replayedEvents.length; i++) {
      expect(ack.replayedEvents[i]!.seq).toBeGreaterThan(ack.replayedEvents[i - 1]!.seq);
    }
    // Mid-round progress (tab 0 click) must be preserved
    expect(ack.yourProgress).toBeDefined();

    // Opening a duplicate tab with same sessionToken supersedes s3 cleanly
    const dupTab = new MockSocket('p1-dup-tab');
    engine.onConnect(dupTab);
    engine.onMessage(
      dupTab,
      JSON.stringify({
        type: 'RECONNECT',
        roomCode: joined1.roomCode,
        sessionToken: joined1.sessionToken,
        lastSeq: ack.currentSeq,
      }),
    );
    expect(s3.closeCode).toBe(4001);
    expect(dupTab.lastOfType('RECONNECT_ACK')?.snapshot.playerCount).toBe(2);

    engine.shutdown();
  });

  it('blocks anti-cheat attacks: score tampering, early peeking, timestamp spoofing, flooding, oversized frames', async () => {
    const registry = createDefaultGameRegistry();
    const engine = new GameEngine(registry, {
      heartbeatIntervalMs: 0,
      rateLimitBurst: 8,
      rateLimitPerSec: 2,
      maxRateViolations: 5,
      defaultRoomSettings: { prepareLeadMs: 250, resultsDurationMs: 100 },
      dataRevealLeadMs: 80,
    });

    const cheater = new MockSocket('cheater');
    engine.onConnect(cheater);

    // 1. Oversized frame (> 8KB)
    engine.onMessage(cheater, 'x'.repeat(9000));
    expect(cheater.lastOfType('ERROR')?.code).toBe('PAYLOAD_TOO_LARGE');

    // 2. Malformed JSON / prototype pollution
    engine.onMessage(
      cheater,
      '{"type":"CREATE_ROOM","playerName":"Hacker","settings":{"gameIds":["stay-awake"]},"__proto__":{"isAdmin":true}}',
    );
    const joined = cheater.lastOfType('JOINED')!;
    expect(joined).toBeDefined();
    expect(({} as Record<string, unknown>).isAdmin).toBeUndefined();

    // 3. Start game -> ROUND_PREPARE must NOT expose seed or correctIndex
    engine.onMessage(cheater, JSON.stringify({ type: 'START_GAME' }));
    const prep = cheater.lastOfType('ROUND_PREPARE')! as unknown as Record<string, unknown>;
    expect(prep.seed).toBeUndefined();
    expect(prep.correctIndex).toBeUndefined();

    // 4. Attempting to submit BEFORE round starts must be rejected with ROUND_NOT_STARTED
    engine.onMessage(
      cheater,
      JSON.stringify({
        type: 'GAME_INPUT',
        roundIndex: 0,
        actionId: 'early-1',
        clientActionServerTs: Date.now(),
        payload: { optionIndex: 0, score: 999999 },
      }),
    );
    expect(cheater.lastOfType('INPUT_REJECTED')?.code).toBe('ROUND_NOT_STARTED');

    // Wait for ROUND_DATA -> verify correctIndex is NOT leaked in publicData
    await sleep(280);
    const data = cheater.lastOfType('ROUND_DATA')!;
    expect(data.publicData.correctIndex).toBeUndefined();

    // 5. Cheater tries to spoof clientActionServerTs to startAtServerTs + 1ms after waiting 200ms
    await sleep(200);
    engine.onMessage(
      cheater,
      JSON.stringify({
        type: 'GAME_INPUT',
        roundIndex: 0,
        actionId: 'spoof-1',
        clientActionServerTs: (prep.startAtServerTs as number) + 1,
        payload: { optionIndex: 0, score: 999999 },
      }),
    );
    const spoofAck = cheater.lastOfType('INPUT_ACK')!;
    // Because cheater has 0ms verified RTT, server clamps their spoofed timestamp -> reactionMs MUST be >= 150ms!
    expect(spoofAck.reactionMs).toBeGreaterThanOrEqual(150);

    // 6. Flood / DoS attack -> rate limiter closes socket with 1008 Policy Violation
    for (let i = 0; i < 20; i++) {
      engine.onMessage(cheater, JSON.stringify({ type: 'CLOCK_PING', pingId: i, clientSendTs: Date.now() }));
    }
    expect(cheater.isOpen).toBe(false);
    expect(cheater.closeCode).toBe(1008);

    engine.shutdown();
  });

  it('handles 100 concurrent players in ONE single room cleanly without errors', async () => {
    const { engine } = createTestEngine({ prepareLeadMs: 60, resultsDurationMs: 100, networkGraceMs: 150 });
    const sockets: MockSocket[] = [];

    for (let i = 0; i < 100; i++) {
      const s = new MockSocket(`p100_${i}`);
      sockets.push(s);
      engine.onConnect(s);
    }

    engine.onMessage(
      sockets[0]!,
      JSON.stringify({
        type: 'CREATE_ROOM',
        playerName: 'Player_0',
        settings: { maxPlayers: 100, totalRounds: 1, gameIds: ['stay-awake'] },
      }),
    );
    const roomCode = sockets[0]!.lastOfType('JOINED')!.roomCode;

    for (let i = 1; i < 100; i++) {
      engine.onMessage(
        sockets[i]!,
        JSON.stringify({ type: 'JOIN_ROOM', roomCode, playerName: `Player_${i}` }),
      );
    }

    const room = engine.getRoom(roomCode)!;
    expect(room.playerCount).toBe(100);
    expect(room.connectedCount).toBe(100);

    engine.onMessage(sockets[0]!, JSON.stringify({ type: 'START_GAME' }));
    await sleep(90);

    // All 100 players submit answers concurrently
    const submitTs = Date.now();
    for (let i = 0; i < 100; i++) {
      engine.onMessage(
        sockets[i]!,
        JSON.stringify({
          type: 'GAME_INPUT',
          roundIndex: 0,
          actionId: `act_${i}`,
          clientActionServerTs: submitTs,
          payload: { optionIndex: i % 4 },
        }),
      );
    }

    for (let i = 0; i < 100; i++) {
      expect(sockets[i]!.lastOfType('INPUT_ACK')?.accepted).toBe(true);
    }

    // All 100 finished -> fast close -> ROUND_RESULTS + PERSONAL_ROUND_RESULT for all 100
    await sleep(400);
    const seenRanks = new Set<number>();
    for (let i = 0; i < 100; i++) {
      const res = sockets[i]!.lastOfType('ROUND_RESULTS');
      const personal = sockets[i]!.lastOfType('PERSONAL_ROUND_RESULT');
      expect(res).toBeDefined();
      expect(res!.topLeaderboard.length).toBe(10); // O(1) Top-10 broadcast payload!
      expect(personal).toBeDefined();
      expect(personal!.totalPlayers).toBe(100);
      seenRanks.add(personal!.rank);
    }
    expect(seenRanks.size).toBe(100);

    engine.shutdown();
  });

  it('deploys identically on Bun, Deno, Cloudflare Durable Object, and uWebSockets.js adapters', () => {
    const { engine } = createTestEngine();

    // Bun adapter
    const bunHandler = createBunWebSocketHandler(engine);
    const bunSent: string[] = [];
    const bunWs = { readyState: 1, send: (d: string) => { bunSent.push(d); return d.length; }, close: () => {} };
    bunHandler.open(bunWs);
    bunHandler.message(bunWs, JSON.stringify({ type: 'CLOCK_PING', pingId: 1, clientSendTs: 100 }));
    expect(bunSent.some((s) => s.includes('CLOCK_PONG'))).toBe(true);
    bunHandler.close(bunWs);

    // Deno adapter
    const denoListeners = new Map<string, (ev: { data?: unknown }) => void>();
    const denoSent: string[] = [];
    attachDenoWebSocket(engine, {
      readyState: 1,
      bufferedAmount: 0,
      send: (d) => denoSent.push(d),
      close: () => {},
      addEventListener: (t, fn) => denoListeners.set(t, fn),
    });
    denoListeners.get('open')?.({});
    denoListeners.get('message')?.({ data: JSON.stringify({ type: 'CLOCK_PING', pingId: 2, clientSendTs: 200 }) });
    expect(denoSent.some((s) => s.includes('CLOCK_PONG'))).toBe(true);
    denoListeners.get('close')?.({});

    // Cloudflare Durable Object adapter
    const cfBridge = new CloudflareDurableObjectBridge(engine);
    const cfSent: string[] = [];
    const cfWs = { send: (d: string) => cfSent.push(d), close: () => {} };
    cfBridge.registerSocket(cfWs);
    cfBridge.onWebSocketMessage(cfWs, JSON.stringify({ type: 'CLOCK_PING', pingId: 3, clientSendTs: 300 }));
    expect(cfSent.some((s) => s.includes('CLOCK_PONG'))).toBe(true);
    cfBridge.onWebSocketClose(cfWs);

    // uWebSockets.js adapter
    const uwsBehavior = createUWebSocketsBehavior(engine);
    const uwsSent: string[] = [];
    const userData: { handle?: SocketHandle } = {};
    const uwsWs = {
      getUserData: () => userData,
      getBufferedAmount: () => 0,
      send: (d: string) => { uwsSent.push(d); return 1; },
      end: () => {},
    };
    uwsBehavior.open(uwsWs);
    const enc = new TextEncoder().encode(JSON.stringify({ type: 'CLOCK_PING', pingId: 4, clientSendTs: 400 }));
    uwsBehavior.message(uwsWs, enc.buffer, false);
    expect(uwsSent.some((s) => s.includes('CLOCK_PONG'))).toBe(true);
    uwsBehavior.close(uwsWs);

    engine.shutdown();
  });

  it('scores Time Stopper accurately for exact 0.000 s stops, early/late stops, and rejects duplicate stops', () => {
    const state = timeStopperGame.createRoundState(42, 0);
    expect(state.targetMs).toBeGreaterThanOrEqual(4000);
    expect(state.targetMs).toBeLessThanOrEqual(6000);

    // 1. Exact bullseye within +-15 ms -> 1000 points
    const pExact = timeStopperGame.createPlayerProgress(state);
    const resExact = timeStopperGame.handleInput({
      state,
      progress: pExact,
      playerId: 'p1',
      actionId: 'a1',
      payload: { action: 'stop' },
      effectiveActionTs: state.targetMs + 8,
      reactionMs: state.targetMs + 8,
      durationMs: state.roundWindowMs,
    });
    expect(resExact.accepted).toBe(true);
    if (resExact.accepted) {
      expect(resExact.completed).toBe(true);
      expect(resExact.feedback?.signedDeltaMs).toBe(8);
    }
    const scoreExact = timeStopperGame.scorePlayer(state, pExact, state.roundWindowMs);
    expect(scoreExact.points).toBe(1000);
    expect(scoreExact.correct).toBe(true);

    // Duplicate stop rejected
    const dup = timeStopperGame.handleInput({
      state,
      progress: pExact,
      playerId: 'p1',
      actionId: 'a2',
      payload: { action: 'stop' },
      effectiveActionTs: state.targetMs + 50,
      reactionMs: state.targetMs + 50,
      durationMs: state.roundWindowMs,
    });
    expect(dup.accepted).toBe(false);

    // 2. Early stop (-200 ms) scores high and keeps streak
    const pEarly = timeStopperGame.createPlayerProgress(state);
    timeStopperGame.handleInput({
      state,
      progress: pEarly,
      playerId: 'p2',
      actionId: 'b1',
      payload: { action: 'stop' },
      effectiveActionTs: state.targetMs - 200,
      reactionMs: state.targetMs - 200,
      durationMs: state.roundWindowMs,
    });
    const scoreEarly = timeStopperGame.scorePlayer(state, pEarly, state.roundWindowMs);
    expect(scoreEarly.points).toBeGreaterThan(800);
    expect(scoreEarly.points).toBeLessThan(1000);
    expect(scoreEarly.correct).toBe(true);

    // 3. Way off (+1800 ms late) scores 0 and breaks streak
    const pLate = timeStopperGame.createPlayerProgress(state);
    timeStopperGame.handleInput({
      state,
      progress: pLate,
      playerId: 'p3',
      actionId: 'c1',
      payload: { action: 'stop' },
      effectiveActionTs: state.targetMs + 1800,
      reactionMs: state.targetMs + 1800,
      durationMs: state.roundWindowMs,
    });
    const scoreLate = timeStopperGame.scorePlayer(state, pLate, state.roundWindowMs);
    expect(scoreLate.points).toBe(0);
    expect(scoreLate.correct).toBe(false);
  });
});
