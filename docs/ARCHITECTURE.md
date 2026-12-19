# Architecture Document — ساحة نبض (Real-Time Game Engine)

## 1. System Architecture & State Ownership

The platform separates **transport**, **authoritative room orchestration**, **modular game plugins**, and **Arabic RTL presentation** into strictly isolated packages. No browser is ever "the host": the server owns every piece of authoritative state.

```mermaid
flowchart LR
  subgraph Clients["Player Devices (40 ms .. 400 ms RTT)"]
    C1["Mobile Browser (40 ms)"]
    C2["Laptop Browser (120 ms)"]
    C3["3G Mobile (400 ms)"]
  end

  subgraph Transport["Pluggable Transport Adapter"]
    WS["ws / Bun / Deno / uWS / Cloudflare DO\n(SocketHandle interface)"]
  end

  subgraph Engine["Authoritative GameEngine (Transport-Agnostic)"]
    RL["TokenBucketRateLimiter\n+ Protocol Validator"]
    HB["Single Global Heartbeat\n& Server RTT Verifier"]
    RM["Room State Machine\n(LOBBY -> COUNTDOWN -> PLAYING -> RESULTS -> PODIUM)"]
    EL["RoomEventLog\n(96-slot Ring Buffer, pre-serialized JSON)"]
    GR["GameRegistry\n(time-stopper, stay-awake, close-tabs)"]
    UL["University Leaderboard\n(points aggregated across all rooms)"]
  end

  C1 & C2 & C3 <-->|"Raw RFC 6455 WebSocket\n(JSON frames <= 8 KB)"| WS
  WS <-->|"onConnect / onMessage / onClose"| RL
  RL --> RM
  HB <-->|"HEARTBEAT_PING / PONG"| WS
  RM --> EL
  RM --> GR
  RM -->|"onUniversityPointsEarned"| UL
```

### State Ownership Matrix

| State | Authoritative Owner | Where Stored | Client Role |
| --- | --- | --- | --- |
| Room lifecycle (`phase`), phase timers, leader election | `Room` (Server) | In-memory `Room` instance (default 8-player cap, configurable up to 200) | Renders current phase only |
| Round plan (`roundPlan`), `seed`, secret answer keys | `Room` + `GameModule` (Server) | Private server memory; never sent ahead of time | Receives only `ROUND_DATA` public payload 450 ms before round start |
| Authoritative clock & start/end/close timestamps | `GameEngine` (Server) | `Date.now()` / injectable `Clock` | Estimates offset via NTP `ClockSynchronizer` |
| Verified player RTT (`verifiedHalfRttMs`) | `GameEngine` (Server) | Measured via server-initiated `HEARTBEAT_PING/PONG` | Cannot forge lower/arbitrary reaction timestamps |
| Player identity, `universityId`, scores, streaks, round progress | `Room` (Server) | `Map<playerId, RoomPlayer>` + 256-bit `sessionToken` | Caches profile (`name`, `universityId`) in `localStorage` and active session (`roomCode`, `playerId`, `sessionToken`, `lastSeq`) in `sessionStorage` |
| Ordered event history (`seq`) | `RoomEventLog` (Server) | Bounded 96-entry circular buffer | Tracks `lastSeq`; deduplicates `ev.seq <= lastSeq` |
| Cumulative University Points Leaderboard | `GameEngine` (Server) | `universityTotals` map exposed via `GET /api/leaderboard/universities` | Renders live ranked standings across 15 Saudi universities |

---

## 2. Message Protocol & HTTP Endpoints

All WebSocket frames are UTF-8 JSON capped at **8,192 bytes** (`MAX_MESSAGE_BYTES`) at both the socket layer and runtime parser (`packages/protocol/src/validator.ts`). Prototype-pollution keys (`__proto__`, `constructor`, `prototype`) and unknown fields are rejected or stripped.

### HTTP Endpoints (`apps/server`)

| Endpoint | Response | Purpose |
| --- | --- | --- |
| `GET /health` | `{ status, uptimeSec, metrics }` | Liveness & room/connection counts |
| `GET /api/metrics` | `{ metrics, memory }` | Live engine counters & process RSS/heap |
| `GET /api/games` | `{ games: GameMetadata[] }` | Lists registered modular game plugins |
| `GET /api/leaderboard/universities` | `{ standings: UniversityStanding[] }` | Cumulative Saudi university standings ranked by total points |

### Client → Server (`C2SMessage`)

| Message `type` | Fields | Purpose |
| --- | --- | --- |
| `CLOCK_PING` | `pingId: number`, `clientSendTs: number` | NTP 4-timestamp clock sync probe |
| `HEARTBEAT_PONG` | `nonce: number` | Reply to server heartbeat; lets server independently verify RTT |
| `CREATE_ROOM` | `playerName: string`, `universityId?: string`, `settings?: { maxPlayers, totalRounds, gameIds }` | Creates an authoritative room (UI fixes `maxPlayers: 8`, slider sets `totalRounds: 1..12`) |
| `JOIN_ROOM` | `roomCode: string`, `playerName: string`, `universityId?: string` | Joins an existing room in `LOBBY` |
| `RECONNECT` | `roomCode: string`, `sessionToken: string`, `lastSeq: number` | Restores dropped/refreshed session with ordered missed-event replay |
| `START_GAME` | _(none)_ | Leader requests match start (server builds private round plan) |
| `PLAY_AGAIN` | _(none)_ | Leader resets room from `PODIUM` back to `LOBBY` |
| `LEAVE_ROOM` | _(none)_ | Explicit departure |
| `GAME_INPUT` | `roundIndex: number`, `actionId: string`, `clientActionServerTs: number`, `payload: Record<string, primitive>` | Sends player action only; server derives `playerId` from socket |

### Server → Client (`S2CMessage`)

| Message `type` | Sequenced (`seq`) | Audience | Fields |
| --- | :---: | --- | --- |
| `WELCOME` | No | Unicast | `connectionId`, `serverNow`, `availableGames[]` |
| `CLOCK_PONG` | No | Unicast | `pingId`, `clientSendTs`, `serverRecvTs`, `serverSendTs`, `measuredHalfRttMs` |
| `HEARTBEAT_PING` | No | Unicast | `nonce`, `serverSendTs` |
| `JOINED` | No | Unicast | `roomCode`, `playerId`, `sessionToken`, `snapshot` |
| `RECONNECT_ACK` | No | Unicast | `roomCode`, `playerId`, `currentSeq`, `replayedEvents[]`, `snapshot`, `yourProgress?` |
| `INPUT_ACK` | No | Unicast | `roundIndex`, `actionId`, `accepted`, `effectiveActionTs`, `reactionMs`, `feedback?` |
| `INPUT_REJECTED` | No | Unicast | `roundIndex`, `actionId`, `code`, `message` |
| `PERSONAL_ROUND_RESULT` | No | Unicast | `roundIndex`, `playerId`, `rank`, `totalPlayers`, `roundPoints`, `totalScore`, `streak`, `details` |
| `ERROR` | No | Unicast | `code`, `message` |
| `PLAYER_JOINED` | Yes | Room | `seq`, `serverTs`, `player` (incl. `universityId`), `playerCount`, `connectedCount` |
| `PLAYER_STATUS` | Yes | Room | `seq`, `serverTs`, `playerId`, `status`, `connectedCount` |
| `PLAYER_REMOVED` | Yes | Room | `seq`, `serverTs`, `playerId`, `reason`, `playerCount`, `connectedCount` |
| `LEADER_CHANGED` | Yes | Room | `seq`, `serverTs`, `leaderId` |
| `ROUND_PREPARE` | Yes | Room | `seq`, `serverTs`, `roundIndex`, `totalRounds`, `gameId`, `gameName`, `startAtServerTs`, `endAtServerTs`, `closeAtServerTs`, `durationMs` |
| `ROUND_DATA` | Yes | Room | `seq`, `serverTs`, `roundIndex`, `gameId`, `seed`, `publicData` |
| `ROUND_PROGRESS` | Yes | Room (throttled 150ms) | `seq`, `serverTs`, `roundIndex`, `completedCount`, `totalPlayers` |
| `ROUND_RESULTS` | Yes | Room | `seq`, `serverTs`, `roundIndex`, `gameId`, `reveal`, `topLeaderboard` (Top 10, incl. `universityId`), `totalPlayers`, `nextRoundAtServerTs` |
| `PODIUM` | Yes | Room | `seq`, `serverTs`, `podium` (Top 3), `topLeaderboard`, `totalPlayers` |
| `ROOM_RESET` | Yes | Room | `seq`, `serverTs`, `players[]` |

---

## 3. Lifecycle of One Round (Sequence Diagram)

```mermaid
sequenceDiagram
  autonumber
  participant C40 as Client A (40 ms RTT)
  participant C400 as Client B (400 ms RTT)
  participant S as Authoritative Room Server

  Note over C40,C400: NTP Clock Sync already converged (offset error <= 5 ms)

  S->>C40: ROUND_PREPARE (seq=10, startAt=T0, endAt=T0+8000, NO seed)
  S->>C400: ROUND_PREPARE (seq=10, startAt=T0, endAt=T0+8000, NO seed)
  Note over C40,C400: Both show synchronized countdown using serverNow()

  Note over S: At T0 - 450 ms (enough for 400 ms RTT, blocks early DevTools peek)
  S->>C40: ROUND_DATA (seq=11, seed, publicData [no secret answers])
  S->>C400: ROUND_DATA (seq=11, seed, publicData [no secret answers])

  Note over C40,C400: Both flip to active play at exact real-world instant T0!

  C400->>S: GAME_INPUT (acted at T0+1000ms, arrives at T0+1200ms)
  C40->>S: GAME_INPUT (acted at T0+1100ms, arrives at T0+1120ms)

  S-->>C40: INPUT_ACK (effectiveActionTs=T0+1100ms, reactionMs=1100)
  S-->>C400: INPUT_ACK (effectiveActionTs=T0+1000ms, reactionMs=1000)
  Note over S: Server clamps clientActionServerTs to [recv - verifiedHalfRtt - 40ms, recv]

  S->>C40: ROUND_PROGRESS (seq=12, throttled every 150ms, pre-serialized once)
  S->>C400: ROUND_PROGRESS (seq=12)

  Note over S: At T0 + 8350 ms (endAt + 350ms networkGraceMs) -> HARD CLOSE
  Note over S: Scores awarded -> added to player & University Leaderboard
  S->>C40: ROUND_RESULTS (seq=13, reveal, Top 10 leaderboard)
  S->>C400: ROUND_RESULTS (seq=13, reveal, Top 10 leaderboard)
  S-->>C40: PERSONAL_ROUND_RESULT (rank #2, +921 pts)
  S-->>C400: PERSONAL_ROUND_RESULT (rank #1, +929 pts)

  C40->>S: Late GAME_INPUT after closeAt
  S-->>C40: INPUT_REJECTED (code: ROUND_CLOSED)
```

---

## 4. Key Engineering Decisions & Where We Drew the Line

### 4.1 Clock Sync & Synchronized Start
- **How it works**: Clients anchor `performance.now()` (monotonic, immune to OS NTP jumps) to an epoch baseline and send a 5-ping burst on connect (`CLOCK_PING`/`CLOCK_PONG`), retaining a 9-sample sliding window. Samples are sorted by lowest RTT and the median offset of the lowest-RTT half is selected. Re-sync runs every 10 seconds.
- **Measured accuracy**: **≤ 5 ms** error across both 40 ms and 400 ms RTT clients under variable jitter.

### 4.2 Fair Answer Timing vs. Hard Cutoff
- Each round defines `startAtServerTs`, `endAtServerTs` (playable cutoff), and `closeAtServerTs = endAtServerTs + 350ms` (`networkGraceMs`).
- When `GAME_INPUT` arrives at `serverRecvTs`:
  1. If `serverRecvTs > closeAtServerTs` or `phase !== 'PLAYING'`, it is strictly refused (`ROUND_CLOSED`).
  2. Server computes `oneWayEst = min(player.verifiedHalfRttMs, 250ms)` (measured strictly from server-initiated `HEARTBEAT_PING/PONG`, capped at 250 ms one-way = 500 ms RTT).
  3. Client's `clientActionServerTs` is clamped into `[serverRecvTs - oneWayEst - 40ms, serverRecvTs]`.
  4. If `effectiveActionTs > endAtServerTs`, the player acted after the playable clock expired and is refused (`LATE_SUBMISSION`).
- In **موقف الوقت (`time-stopper`)**, this same latency-compensated `reactionMs` computes `signedDeltaMs = reactionMs - targetMs`, so a 400 ms phone and a 40 ms laptop aiming for `0.000 s` are judged on the exact same footing.

### 4.3 Zero-Flash Client Architecture & RTL Craft
- The web client (`apps/web/src/main.ts`) mounts a persistent viewport shell (`header`, `main#stage`, `footer`, `toast-root`) **once** on boot and routes updates across 5 granular channels (`telemetry`, `progress`, `input`, `toast`, `full`). High-frequency network pings, progress ticks, and in-round tab/button clicks patch DOM nodes strictly in place—eliminating flicker and preserving input focus.
- Countdown rails animate strictly via GPU `transform: scaleX(...)` with `[dir="rtl"] .time-rail-fill { transform-origin: right center; }`.
- All CSS spacing uses a 4 px grid with logical RTL properties (`padding-inline`, `margin-inline-start/end`, `text-align: start/end`, `inset-inline-end`) and locally bundled **Thmanyah Serif Text** + **Thmanyah Sans** WOFF2 fonts.

### 4.4 Scaling to 100 Players in ONE Room & 500 Concurrent Rooms
1. **Single JSON serialization per broadcast**: `RoomEventLog.append()` serializes each sequenced event **once**, and `broadcastRaw()` writes that string to all sockets.
2. **Throttled `ROUND_PROGRESS` (150 ms coalescing)**: Prevents `O(N²)` broadcast storms during bursts.
3. **Top-10 Shared Broadcast + Unicast Personal Rank**: Fixed O(1) broadcast payload size regardless of player count.
4. **Slow-consumer backpressure guard**: Drops droppable progress events above 256 KB `bufferedAmount` and closes stalled sockets above 512 KB.
5. **Single global heartbeat timer**: One `setInterval` sweeps all connections instead of per-socket timers.

### 4.5 Alternatives Rejected & Why
- **Rejected Socket.IO / Colyseus / Supabase Realtime / Firebase**: Adds vendor lock-in and hides room state ownership, backpressure, and replay semantics. Raw RFC 6455 behind our 5-member `SocketHandle` works identically on `ws`, `uWebSockets.js`, Bun, Deno, and Cloudflare Durable Objects.
- **Rejected Peer-to-Peer / Browser Host**: Breaks on host tab closure and enables trivial DevTools score tampering.
- **Rejected Full-Page `innerHTML` Re-Renders on Every Message**: Caused visible stage flashing on `CLOCK_PONG`, `ROUND_PROGRESS`, and multi-tap clicks (`close-tabs`); replaced with granular in-place DOM patching.
- **Rejected Sending Round Seed in `ROUND_PREPARE` (2s early)**: Split into `ROUND_PREPARE` (`T - 2000ms`) and `ROUND_DATA` (`T - 450ms`) to prevent DevTools early peeking while preserving synchronized start for 400 ms RTT clients.

---

## 5. Multi-Server Scaling & Crash Recovery Design

Each `Room` is a completely independent actor with zero cross-room mutable state (only the global University Leaderboard aggregates points asynchronously).

### Routing Players to Their Room's Server
1. **Room-Directory Sticky Routing (Node / Bun / uWS cluster)**: Redis hash (`room:{roomCode} -> nodeId`) or shard-prefixed room codes routed at an L7 WebSocket gateway (Nginx / Envoy / Caddy / Cloudflare Proxy). Global university totals move to a Redis `ZINCRBY leaderboard:universities <points> <universityId>` sorted set for O(log N) cross-node aggregation.
2. **Actor-per-Room on Cloudflare Durable Objects**: `CloudflareDurableObjectBridge` (`packages/transports/adapters`) pins each room directly via `env.ROOMS.idFromName(roomCode)`.

### Server Restart Recovery
- **Current single-node in-memory mode**: On `SIGTERM`/`SIGINT`, `engine.shutdown()` closes sockets gracefully with WS `1001 ("Server shutting down")`; post-restart reconnect returns `INVALID_SESSION` cleanly so clients never hang.
- **Multi-server crash-resilient upgrade path**: Snapshot compact `RoomCheckpoint` (~2–4 KB JSON: `settings`, `players[]`, `roundPlan`, `nextRoundIndex`, `seq`) to Redis or Durable Object SQLite at each discrete phase boundary (`LOBBY`, `ROUND_PREPARE`, `ROUND_RESULTS`, `PODIUM`) so a replacement node hydrates the room with all identities, university badges, and scores intact upon the first `RECONNECT`.
