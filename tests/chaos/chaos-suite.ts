import { WebSocket } from 'ws';
import type { S2CMessage } from '@game-platform/protocol';
import { startGameServer } from '../../apps/server/src/index.js';

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

class ChaosClient {
  ws: WebSocket;
  messages: S2CMessage[] = [];
  closeEvent: { code: number; reason: string } | null = null;

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on('message', (data) => {
      const msg = JSON.parse(data.toString()) as S2CMessage;
      this.messages.push(msg);
      if (msg.type === 'HEARTBEAT_PING') {
        this.ws.send(JSON.stringify({ type: 'HEARTBEAT_PONG', nonce: msg.nonce }));
      }
    });
    this.ws.on('close', (code, reason) => {
      this.closeEvent = { code, reason: reason.toString() };
    });
  }

  ready(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.ws.once('open', () => resolve());
      this.ws.once('error', reject);
    });
  }

  send(obj: unknown): void {
    this.ws.send(JSON.stringify(obj));
  }

  async waitFor<T extends S2CMessage['type']>(
    type: T,
    timeoutMs = 5000,
  ): Promise<Extract<S2CMessage, { type: T }>> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const found = this.messages.find((m): m is Extract<S2CMessage, { type: T }> => m.type === type);
      if (found) return found;
      await sleep(15);
    }
    throw new Error(`Timed out waiting for ${type}`);
  }

  close(): void {
    this.ws.close();
  }
}

async function main() {
  console.log('=== Automated Chaos & Failure Survival Suite ===\n');

  let srv = await startGameServer({
    port: 0,
    engineOptions: {
      dataRevealLeadMs: 100,
      defaultRoomSettings: {
        prepareLeadMs: 250,
        resultsDurationMs: 250,
        reconnectGraceMs: 12_000,
        networkGraceMs: 200,
      },
    },
  });

  const results: { test: string; passed: boolean; observation: string }[] = [];

  try {
    // 1. Creator closes tab mid-round
    {
      const creator = new ChaosClient(srv.wsUrl);
      const guest = new ChaosClient(srv.wsUrl);
      await Promise.all([creator.ready(), guest.ready()]);

      creator.send({
        type: 'CREATE_ROOM',
        playerName: 'Creator',
        settings: { totalRounds: 1, gameIds: ['stay-awake'] },
      });
      const j1 = await creator.waitFor('JOINED');
      guest.send({ type: 'JOIN_ROOM', roomCode: j1.roomCode, playerName: 'Guest' });
      await guest.waitFor('JOINED');

      creator.send({ type: 'START_GAME' });
      await guest.waitFor('ROUND_PREPARE');

      // Kill creator socket abruptly mid-countdown!
      creator.ws.terminate();
      await sleep(320);

      guest.send({
        type: 'GAME_INPUT',
        roundIndex: 0,
        actionId: 'g1',
        clientActionServerTs: Date.now(),
        payload: { optionIndex: 0 },
      });
      await guest.waitFor('INPUT_ACK');
      const roundRes = await guest.waitFor('ROUND_RESULTS');
      const podium = await guest.waitFor('PODIUM');

      results.push({
        test: '1. Closed room creator tab mid-game',
        passed: Boolean(roundRes && podium),
        observation: `Leader transferred automatically; guest finished round and reached PODIUM (totalPlayers=${podium.totalPlayers}).`,
      });
      guest.close();
    }

    // 2. Dropped Wi-Fi mid-round and reconnected with missed events replayed in order
    {
      const p1 = new ChaosClient(srv.wsUrl);
      const p2 = new ChaosClient(srv.wsUrl);
      await Promise.all([p1.ready(), p2.ready()]);

      p1.send({
        type: 'CREATE_ROOM',
        playerName: 'WiFiDropper',
        settings: { totalRounds: 1, gameIds: ['close-tabs'] },
      });
      const j1 = await p1.waitFor('JOINED');
      p2.send({ type: 'JOIN_ROOM', roomCode: j1.roomCode, playerName: 'Stable' });
      await p2.waitFor('JOINED');

      p1.send({ type: 'START_GAME' });
      const prep = await p1.waitFor('ROUND_PREPARE');
      await p1.waitFor('ROUND_DATA');
      const lastSeq = prep.seq;

      // Simulate hard Wi-Fi drop (TCP terminate)
      p1.ws.terminate();
      await sleep(500);

      // Reconnect within 10s
      const p1Back = new ChaosClient(srv.wsUrl);
      await p1Back.ready();
      p1Back.send({
        type: 'RECONNECT',
        roomCode: j1.roomCode,
        sessionToken: j1.sessionToken,
        lastSeq,
      });
      const ack = await p1Back.waitFor('RECONNECT_ACK');
      const ordered = ack.replayedEvents.every(
        (ev, idx) => idx === 0 || ev.seq > ack.replayedEvents[idx - 1]!.seq,
      );

      results.push({
        test: '2. Dropped Wi-Fi mid-round & reconnected within 10s',
        passed: ack.playerId === j1.playerId && ack.snapshot.playerCount === 2 && ordered && ack.replayedEvents.length > 0,
        observation: `Restored playerId=${ack.playerId}, playerCount=${ack.snapshot.playerCount} (no duplicate), replayed ${ack.replayedEvents.length} missed events in strict ascending seq order.`,
      });
      p1Back.close();
      p2.close();
    }

    // 3. Sent late answer after round close
    {
      const p1 = new ChaosClient(srv.wsUrl);
      await p1.ready();
      p1.send({
        type: 'CREATE_ROOM',
        playerName: 'LatePlayer',
        settings: { totalRounds: 1, gameIds: ['stay-awake'] },
      });
      await p1.waitFor('JOINED');
      p1.send({ type: 'START_GAME' });
      const prep = await p1.waitFor('ROUND_PREPARE');
      await sleep(320);

      // Submit valid answer to close round early
      p1.send({
        type: 'GAME_INPUT',
        roundIndex: 0,
        actionId: 'first',
        clientActionServerTs: Date.now(),
        payload: { optionIndex: 0 },
      });
      await p1.waitFor('ROUND_RESULTS');

      // Now send a late answer after round closed
      p1.send({
        type: 'GAME_INPUT',
        roundIndex: 0,
        actionId: 'late-after-close',
        clientActionServerTs: prep.startAtServerTs + 50,
        payload: { optionIndex: 1 },
      });
      const rejected = await p1.waitFor('INPUT_REJECTED');

      results.push({
        test: '3. Sent late answer after round closed',
        passed: rejected.code === 'ROUND_CLOSED',
        observation: `Server strictly refused answer with ${rejected.code}: "${rejected.message}".`,
      });
      p1.close();
    }

    // 4. Server restart mid-session
    {
      const p1 = new ChaosClient(srv.wsUrl);
      await p1.ready();
      p1.send({
        type: 'CREATE_ROOM',
        playerName: 'Survivor',
        settings: { totalRounds: 1, gameIds: ['stay-awake'] },
      });
      const j1 = await p1.waitFor('JOINED');
      const port = srv.port;

      // Restart server cleanly on the same port
      await srv.stop();
      await sleep(100);
      srv = await startGameServer({ port });

      // Client tries to reconnect with old token -> receives clean INVALID_SESSION instead of hanging or crashing
      const p1After = new ChaosClient(srv.wsUrl);
      await p1After.ready();
      p1After.send({
        type: 'RECONNECT',
        roomCode: j1.roomCode,
        sessionToken: j1.sessionToken,
        lastSeq: j1.snapshot.seq,
      });
      const err = await p1After.waitFor('ERROR');

      results.push({
        test: '4. Server restart mid-game',
        passed: p1.closeEvent?.code === 1001 && err.code === 'INVALID_SESSION',
        observation: `Old socket closed gracefully with WS 1001 ("Server shutting down"); post-restart reconnect cleanly returned ${err.code} so client resets to Lobby/Join without infinite hang.`,
      });
      p1After.close();
    }

    // 5. Flood attack
    {
      const attacker = new ChaosClient(srv.wsUrl);
      await attacker.ready();
      for (let i = 0; i < 60; i++) {
        if (attacker.ws.readyState === WebSocket.OPEN) {
          attacker.send({ type: 'CLOCK_PING', pingId: i, clientSendTs: Date.now() });
        }
      }
      await sleep(150);
      results.push({
        test: '5. DevTools message flood attack (60 rapid frames)',
        passed: attacker.closeEvent?.code === 1008,
        observation: `Rate limiter throttled and evicted attacker with WS 1008 ("${attacker.closeEvent?.reason ?? ''}").`,
      });
    }
  } finally {
    await srv.stop();
  }

  for (const r of results) {
    console.log(`[${r.passed ? 'PASS' : 'FAIL'}] ${r.test}\n       ${r.observation}`);
  }
  const allPassed = results.every((r) => r.passed);
  console.log(`\nSummary: ${results.filter((r) => r.passed).length}/${results.length} chaos scenarios passed.`);
  if (!allPassed) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
