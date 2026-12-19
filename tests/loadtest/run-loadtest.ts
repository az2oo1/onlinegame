import { type ChildProcess, spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { WebSocket } from 'ws';
import type { S2CMessage } from '@game-platform/protocol';
import { startGameServer } from '../../apps/server/src/index.js';

interface LatencyStats {
  count: number;
  min: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

function summarize(samples: number[]): LatencyStats {
  if (samples.length === 0) return { count: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  const sorted = samples.slice().sort((a, b) => a - b);
  const pick = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!;
  return {
    count: sorted.length,
    min: +sorted[0]!.toFixed(2),
    p50: +pick(0.5).toFixed(2),
    p95: +pick(0.95).toFixed(2),
    p99: +pick(0.99).toFixed(2),
    max: +sorted[sorted.length - 1]!.toFixed(2),
  };
}

class BotClient {
  ws!: WebSocket;
  roomCode = '';
  playerId = '';
  private pendingInputTs = new Map<string, number>();
  private joinResolve?: () => void;
  private resultsResolve?: () => void;
  private roundStarted = false;

  constructor(
    private readonly url: string,
    readonly name: string,
    private readonly latencies: { inputAck: number[]; broadcastLag: number[] },
    private readonly errors: string[],
  ) {}

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      ws.once('open', () => resolve());
      ws.once('error', (err) => {
        this.errors.push(`connect error: ${err.message}`);
        reject(err);
      });
      ws.on('message', (data) => {
        const now = Date.now();
        let msg: S2CMessage;
        try {
          msg = JSON.parse(data.toString()) as S2CMessage;
        } catch {
          return;
        }

        if (msg.type === 'HEARTBEAT_PING') {
          ws.send(JSON.stringify({ type: 'HEARTBEAT_PONG', nonce: msg.nonce }));
          return;
        }

        if (msg.type === 'JOINED') {
          this.roomCode = msg.roomCode;
          this.playerId = msg.playerId;
          this.joinResolve?.();
          return;
        }

        if (msg.type === 'ROUND_PREPARE') {
          this.latencies.broadcastLag.push(Math.max(0, now - msg.serverTs));
          const delay = Math.max(10, msg.startAtServerTs - Date.now() + 25 + Math.floor(Math.random() * 150));
          this.roundStarted = false;
          setTimeout(() => {
            if (ws.readyState === WebSocket.OPEN && !this.roundStarted) {
              this.roundStarted = true;
              const actionId = `bot_${this.playerId}_${msg.roundIndex}`;
              this.pendingInputTs.set(actionId, performance.now());
              ws.send(
                JSON.stringify({
                  type: 'GAME_INPUT',
                  roundIndex: msg.roundIndex,
                  actionId,
                  clientActionServerTs: Date.now(),
                  payload: msg.gameId === 'stay-awake' ? { optionIndex: Math.floor(Math.random() * 4) } : { tabId: 0 },
                }),
              );
            }
          }, delay);
          return;
        }

        if (msg.type === 'INPUT_ACK') {
          const sent = this.pendingInputTs.get(msg.actionId);
          if (sent !== undefined) {
            this.latencies.inputAck.push(performance.now() - sent);
            this.pendingInputTs.delete(msg.actionId);
          }
          return;
        }

        if (msg.type === 'ROUND_RESULTS') {
          this.latencies.broadcastLag.push(Math.max(0, now - msg.serverTs));
          this.resultsResolve?.();
          return;
        }

        if (msg.type === 'ERROR') {
          this.errors.push(`${msg.code}: ${msg.message}`);
        }
      });
    });
  }

  createRoom(maxPlayers: number, totalRounds: number, gameIds: string[]): Promise<string> {
    return new Promise((resolve) => {
      this.joinResolve = () => resolve(this.roomCode);
      this.ws.send(
        JSON.stringify({
          type: 'CREATE_ROOM',
          playerName: this.name,
          settings: { maxPlayers, totalRounds, gameIds },
        }),
      );
    });
  }

  joinRoom(code: string): Promise<void> {
    return new Promise((resolve) => {
      this.joinResolve = () => resolve();
      this.ws.send(JSON.stringify({ type: 'JOIN_ROOM', roomCode: code, playerName: this.name }));
    });
  }

  startGame(): void {
    this.ws.send(JSON.stringify({ type: 'START_GAME' }));
  }

  waitForRoundResults(): Promise<void> {
    return new Promise((resolve) => {
      this.resultsResolve = () => resolve();
    });
  }

  close(): void {
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.close();
    }
  }
}

async function spawnIsolatedServer(port: number): Promise<{
  proc: ChildProcess;
  httpUrl: string;
  wsUrl: string;
  stop: () => Promise<void>;
}> {
  const proc = spawn(process.execPath, ['apps/server/dist/index.js'], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const httpUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  // Wait for /health
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`${httpUrl}/health`);
      if (res.ok) break;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  return {
    proc,
    httpUrl,
    wsUrl,
    stop: () =>
      new Promise<void>((resolve) => {
        proc.once('exit', () => resolve());
        proc.kill('SIGTERM');
        setTimeout(() => {
          proc.kill('SIGKILL');
          resolve();
        }, 2000);
      }),
  };
}

async function fetchServerMemory(httpUrl: string) {
  const res = await fetch(`${httpUrl}/api/metrics`);
  return (await res.json()) as {
    metrics: { activeRooms: number; activeConnections: number; totalMessagesProcessed: number };
    memory: { rssMB: number; heapUsedMB: number; heapTotalMB: number };
  };
}

async function runScenario(
  roomsCount: number,
  playersPerRoom: number,
  label: string,
  isolatedProcess = false,
) {
  const totalClients = roomsCount * playersPerRoom;
  console.log(
    `\n=== Load Test: ${label} (${roomsCount} rooms x ${playersPerRoom} players = ${totalClients} sockets, ${isolatedProcess ? 'isolated server process' : 'in-process'}) ===`,
  );

  let wsUrl = '';
  let httpUrl = '';
  let stopServer: () => Promise<void>;

  if (isolatedProcess) {
    const port = 3400 + Math.floor(Math.random() * 500);
    const iso = await spawnIsolatedServer(port);
    wsUrl = iso.wsUrl;
    httpUrl = iso.httpUrl;
    stopServer = iso.stop;
  } else {
    const srv = await startGameServer({
      port: 0,
      engineOptions: {
        heartbeatIntervalMs: 15_000,
        dataRevealLeadMs: 100,
        progressThrottleMs: 150,
        defaultRoomSettings: {
          maxPlayers: Math.max(100, playersPerRoom),
          totalRounds: 1,
          gameIds: ['stay-awake'],
          prepareLeadMs: 400,
          resultsDurationMs: 200,
          networkGraceMs: 250,
        },
      },
    });
    wsUrl = srv.wsUrl;
    httpUrl = srv.httpUrl;
    stopServer = srv.stop;
  }

  const baseSrvStats = await fetchServerMemory(httpUrl);
  const latencies = { inputAck: [] as number[], broadcastLag: [] as number[] };
  const errors: string[] = [];
  const bots: BotClient[] = [];
  const t0 = performance.now();

  try {
    const batchSize = 200;
    const roomLeaders: BotClient[] = [];
    const roomMembers: BotClient[][] = [];

    for (let r = 0; r < roomsCount; r++) {
      const members: BotClient[] = [];
      for (let p = 0; p < playersPerRoom; p++) {
        const bot = new BotClient(wsUrl, `R${r}P${p}`, latencies, errors);
        bots.push(bot);
        members.push(bot);
      }
      roomLeaders.push(members[0]!);
      roomMembers.push(members);
    }

    for (let i = 0; i < bots.length; i += batchSize) {
      await Promise.all(bots.slice(i, i + batchSize).map((b) => b.connect()));
    }
    const connectMs = performance.now() - t0;

    const tJoin = performance.now();
    for (let i = 0; i < roomsCount; i += 50) {
      const slice = roomMembers.slice(i, i + 50);
      await Promise.all(
        slice.map(async (members) => {
          const code = await members[0]!.createRoom(Math.max(100, playersPerRoom), 1, ['stay-awake']);
          await Promise.all(members.slice(1).map((m) => m.joinRoom(code)));
        }),
      );
    }
    const joinMs = performance.now() - tJoin;

    const tRound = performance.now();
    const resultsPromises = bots.map((b) => b.waitForRoundResults());
    for (const leader of roomLeaders) {
      leader.startGame();
    }
    await Promise.all(resultsPromises);
    const roundMs = performance.now() - tRound;

    const peakSrvStats = await fetchServerMemory(httpUrl);
    const serverHeapDeltaMB = +(peakSrvStats.memory.heapUsedMB - baseSrvStats.memory.heapUsedMB).toFixed(2);
    const serverRssDeltaMB = +(peakSrvStats.memory.rssMB - baseSrvStats.memory.rssMB).toFixed(2);
    const serverHeapPerRoomKB = +((serverHeapDeltaMB * 1024) / roomsCount).toFixed(2);

    const summary = {
      label,
      isolatedServerProcess: isolatedProcess,
      rooms: roomsCount,
      playersPerRoom,
      totalClients,
      connectMs: Math.round(connectMs),
      joinMs: Math.round(joinMs),
      roundCompletionMs: Math.round(roundMs),
      messagesProcessed: peakSrvStats.metrics.totalMessagesProcessed,
      errorCount: errors.length,
      inputAckLatencyMs: summarize(latencies.inputAck),
      broadcastDeliveryLagMs: summarize(latencies.broadcastLag),
      serverMemory: {
        baseHeapMB: baseSrvStats.memory.heapUsedMB,
        peakHeapMB: peakSrvStats.memory.heapUsedMB,
        peakRssMB: peakSrvStats.memory.rssMB,
        heapDeltaMB: serverHeapDeltaMB,
        rssDeltaMB: serverRssDeltaMB,
        heapPerRoomKB: serverHeapPerRoomKB,
      },
    };

    console.log(JSON.stringify(summary, null, 2));
    return summary;
  } finally {
    for (const b of bots) b.close();
    await stopServer();
  }
}

async function main() {
  const arg = process.argv.find((a) => a.startsWith('--scenario='))?.split('=')[1] ?? 'all';
  const isolated = process.argv.includes('--isolated');

  if (arg === 'single-room-100' || arg === 'all') {
    await runScenario(1, 100, 'Kahoot Single Room (100 Players)', isolated);
  }
  if (arg === '500-rooms-8' || arg === 'all') {
    await runScenario(500, 8, 'STL Multi-Room Scale (500 Rooms x 8 Players)', isolated);
  }
  if (arg === 'breaking-point') {
    for (const rooms of [500, 750, 1000, 1250]) {
      try {
        const res = await runScenario(rooms, 8, `Breaking Point Probe (${rooms} Rooms x 8)`, true);
        if (res.errorCount > 0 || res.inputAckLatencyMs.p99 > 200) {
          console.log(
            `\n>>> Breaking point (p99 > 200ms or errors > 0) reached at ${rooms} rooms (${rooms * 8} concurrent sockets)`,
          );
          break;
        }
      } catch (err) {
        console.log(`\n>>> Hard failure at ${rooms} rooms (${rooms * 8} sockets): ${(err as Error).message}`);
        break;
      }
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
