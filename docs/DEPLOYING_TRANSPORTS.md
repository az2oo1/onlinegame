# Deploying on Any WebSocket Runtime & Adding New Games

## 1. Plugging in Any WebSocket Transport

`packages/engine` has **zero** dependency on Node.js `http`, `ws`, or any proprietary SDK. Any WebSocket server works by bridging its native socket to the 5-member `SocketHandle` interface (`packages/engine/src/transport.ts`) and calling `engine.onConnect`, `engine.onMessage`, and `engine.onClose`.

### Option A: Node.js (`ws`) — Included in `apps/server`
```ts
import { GameEngine } from '@game-platform/engine';
import { createDefaultGameRegistry } from '@game-platform/games';
import { attachWsTransport } from '@game-platform/transport-ws';

const engine = new GameEngine(createDefaultGameRegistry());
attachWsTransport(engine, { port: 3001, path: '/ws' });
```

### Option B: Bun Native WebSockets
```ts
import { GameEngine } from '@game-platform/engine';
import { createDefaultGameRegistry } from '@game-platform/games';
import { createBunWebSocketHandler } from '@game-platform/transport-adapters';

const engine = new GameEngine(createDefaultGameRegistry());

Bun.serve({
  port: 3001,
  fetch(req, server) {
    if (server.upgrade(req)) return;
    return new Response('OK');
  },
  websocket: createBunWebSocketHandler(engine),
});
```

### Option C: Deno Native WebSockets
```ts
import { GameEngine } from '@game-platform/engine';
import { createDefaultGameRegistry } from '@game-platform/games';
import { attachDenoWebSocket } from '@game-platform/transport-adapters';

const engine = new GameEngine(createDefaultGameRegistry());

Deno.serve({ port: 3001 }, (req) => {
  const { socket, response } = Deno.upgradeWebSocket(req);
  attachDenoWebSocket(engine, socket);
  return response;
});
```

### Option D: Cloudflare Durable Objects (1 Room = 1 Global Actor)
```ts
import { GameEngine } from '@game-platform/engine';
import { createDefaultGameRegistry } from '@game-platform/games';
import { CloudflareDurableObjectBridge } from '@game-platform/transport-adapters';

export class GameRoomDO {
  private readonly engine = new GameEngine(createDefaultGameRegistry(), { heartbeatIntervalMs: 0 });
  private readonly bridge = new CloudflareDurableObjectBridge(this.engine);

  async fetch(request: Request) {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    this.bridge.registerSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    this.bridge.onWebSocketMessage(ws, message);
  }

  webSocketClose(ws: WebSocket) {
    this.bridge.onWebSocketClose(ws);
  }
}
```

### Option E: `uWebSockets.js` (C++ Ultra-Low-Latency)
```ts
import uWS from 'uWebSockets.js';
import { GameEngine } from '@game-platform/engine';
import { createDefaultGameRegistry } from '@game-platform/games';
import { createUWebSocketsBehavior } from '@game-platform/transport-adapters';

const engine = new GameEngine(createDefaultGameRegistry());
uWS.App().ws('/ws', createUWebSocketsBehavior(engine)).listen(3001, () => {});
```

---

## 2. Adding a New Modular Game Plugin

Create a single file implementing `GameModule<TRoundState, TPlayerProgress>` (see `packages/games/src/time-stopper.ts` for a complete real-world example):

```ts
import { SeededRandom } from '@game-platform/protocol';
import type { GameModule } from '@game-platform/engine';

export const catchCoffeeGame: GameModule<MyState, MyProgress> = {
  metadata: {
    id: 'catch-coffee',
    name: 'الحق القهوة',
    description: 'اضغط على أكواب القهوة قبل انسكابها',
    defaultDurationMs: 6000,
    minPlayers: 1,
    maxPlayers: 200,
  },
  createRoundState(seed, roundIndex) { /* deterministic from SeededRandom(seed) */ },
  getPublicData(state) { /* public payload only */ },
  createPlayerProgress(state) { /* initial per-player progress */ },
  getPublicPlayerProgress(progress) { /* restored on reconnect */ },
  handleInput(ctx) { /* authoritative validation & progress mutation */ },
  scorePlayer(state, progress, durationMs) { /* pure authoritative scoring */ },
  getRevealData(state) { /* revealed at ROUND_RESULTS */ },
};
```

Then register it in one line inside `packages/games/src/index.ts`:
```ts
export function createDefaultGameRegistry(): GameRegistry {
  return new GameRegistry()
    .register(timeStopperGame)
    .register(stayAwakeGame)
    .register(closeTabsGame)
    .register(catchCoffeeGame);
}
```
The engine, protocol, clock sync, reconnect replay, room & university leaderboards, and anti-cheat all work automatically with zero changes!
