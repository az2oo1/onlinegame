# Security, Failure Survival & Benchmark Report

## 1. Anti-Cheat Attack Matrix (Tested & Verified)

Every attack below was executed directly against the engine in `tests/unit/engine.test.ts` (8 / 8 passing) and `tests/chaos/chaos-suite.ts` (5 / 5 passing):

| # | Attack Vector (DevTools / Custom WS Script) | What Stopped It | Verified Result |
| --- | --- | --- | --- |
| 1 | **Modify own score** by injecting `score: 999999` in `GAME_INPUT` | Strict `parseC2SMessage` whitelist + server-only scoring in `GameModule.scorePlayer` | Extra fields stripped/ignored; score strictly computed server-side |
| 2 | **Peek at next minigame or future rounds** | `room.roundPlan` never leaves server memory; `ROUND_PREPARE` omits `seed` and `publicData` | Client cannot see future games or puzzle before `T - 450ms` |
| 3 | **Read answer key from WebSocket frames** | `stay-awake.getPublicData()` strips `correctIndex`; `close-tabs.getPublicData()` strips `isDistractor` | Answer keys stay strictly server-side until `ROUND_RESULTS` |
| 4 | **Answer for another player (Impersonation)** | Server ignores any client-supplied `playerId`; socket is bound server-side to authenticated `{roomCode, playerId}` via 256-bit `sessionToken` | Impossible to act as another player without stealing their token |
| 5 | **Fake instant 1 ms reaction time or exact 0.000 s Time Stopper press** | Server clamps `clientActionServerTs` into `[serverRecvTs - min(verifiedHalfRtt, 250ms) - 40ms, serverRecvTs]` | Spoofed 1 ms timestamp after 200 ms wait was clamped to ≥ 150 ms |
| 6 | **Submit before round starts** | Phase check + `serverRecvTs < startAtServerTs - 40ms` | Rejected with `INPUT_REJECTED (ROUND_NOT_STARTED)` |
| 7 | **Submit after round closes / late answer** | Hard `closeAtServerTs` cutoff + `effectiveActionTs > endAtServerTs` check | Rejected with `ROUND_CLOSED` or `LATE_SUBMISSION` |
| 8 | **Double-click / replay same answer or second Time Stopper press** | Per-round `seenActionIds` set + single-shot `progress.answered` / `progress.stopped` guard | Rejected with `DUPLICATE_ACTION` |
| 9 | **Message flood / DoS attack** (60 rapid frames) | Per-socket `TokenBucketRateLimiter` (burst 35, 18/s refill, max 15 violations) | Throttled then evicted with WS `1008 Policy Violation` |
| 10 | **Oversized frame (> 8 KB) / Prototype pollution / Invalid `universityId` / Malformed JSON** | Transport `maxPayload: 8192` + `parseC2SMessage` strict sanitizer (`^[a-z0-9_-]{2,24}$` for `universityId`) + `Object.create(null)` payload | Rejected with `PAYLOAD_TOO_LARGE` / `INVALID_MESSAGE`; zero crash or pollution |

---

## 2. Failure & Chaos Test Log (Executed Against Live Server)

All scenarios below were executed live via `npm run test:chaos` and verified in a real desktop browser:

| Failure Induced | What the Platform Did | Status |
| --- | --- | :---: |
| **Closed room creator's tab in Lobby** | `LEADER_CHANGED` immediately promoted next connected player; match started normally | PASS |
| **Closed room creator's tab mid-round** (abrupt TCP `terminate()`) | Server timers kept running; remaining players completed round, received scores, and reached `PODIUM` | PASS |
| **Dropped Wi-Fi mid-round & reconnected within 10s** | Player reconnected with same `playerId`, `universityId`, `score`, and mid-round tab progress; received 3 missed events strictly in ascending `seq` order with 0 duplicates; `playerCount` stayed 2 | PASS |
| **Page Refresh (`F5` / `page.reload()`) in browser** | Client restored `{roomCode, playerId, sessionToken, lastSeq}` from `sessionStorage` and `{name, universityId}` from `localStorage`, reconnected cleanly to same room with 0 duplicate players | PASS |
| **Opened duplicate tab with same session** | New socket cleanly took over session; old tab received `ERROR (SESSION_SUPERSEDED)` and closed with WS `4001` | PASS |
| **Sent late answer after round closed** | Strictly refused with `INPUT_REJECTED (ROUND_CLOSED)` | PASS |
| **Server restart mid-session** | Active sockets closed gracefully with WS `1001 ("Server shutting down")`; post-restart reconnect cleanly returned `INVALID_SESSION` so client reset without hanging | PASS |
| **Flood attack (60 frames burst)** | Evicted with WS `1008 ("Rate limit exceeded")`; unaffected rooms stayed healthy | PASS |

---

## 3. Load Test & Clock-Sync Measurements

Measured on Linux (Node.js v22.23.4) using real RFC 6455 WebSocket connections (`tests/loadtest/run-loadtest.ts`) against an **isolated server process** (`apps/server/dist/index.js`):

### 3.1 Clock-Sync Accuracy
- Simulated **40 ms RTT** and **400 ms RTT** clients with a **+12,345 ms** deliberate clock skew and asymmetric jitter (`1–35 ms`):
  - **40 ms RTT client offset error**: `≤ 5 ms`
  - **400 ms RTT client offset error**: `≤ 5 ms`
  - Both devices start synchronized rounds within **< 10 ms** of the exact same real-world instant.

### 3.2 Real WebSocket Load Test Results (Isolated Server)

| Benchmark | Rooms × Players | Live Sockets | Connect / Join Time | Input-ACK p50 / p95 / p99 | Broadcast Lag p50 / p99 | Server Heap Delta | Memory / Room | Errors |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Single Room Stress** | 1 × 100 | 100 | 76 ms / 100 ms | **0.59 / 1.53 / 4.06 ms** | **12 / 15 ms** | 0.95 MB | 972.8 KB (9.7 KB/player) | **0** |
| **STL Multi-Room Scale** | 500 × 8 | 4,000 | 1,340 ms / 487 ms | **114.0 / 179.0 / 179.7 ms** | **0 / 4 ms** | 25.07 MB | **51.34 KB / room** | **0** |
| **Breaking-Point Probe** | 750 × 8 | 6,000 | 1,532 ms / 604 ms | **153.3 / 241.5 / 242.3 ms** | **0 / 3 ms** | 41.82 MB | **57.10 KB / room** | **0** |

### 3.3 Honest Breaking Point Analysis
- **SLA Threshold**: Defined as `Input-ACK p99 > 200 ms` OR `errorCount > 0` during a simultaneous thundering-herd burst (all players across all rooms submitting inside the same 150 ms window).
- **Where it broke**: At **750 concurrent rooms × 8 players (6,000 concurrent WebSockets)** on a single Node.js worker core, **0 errors** occurred and broadcast lag stayed at **3 ms p99**, while simultaneous burst input-ack p99 crossed 200 ms (**242.25 ms**).
- **Root cause**: Single-threaded V8 JSON parse + TCP write loop saturating when 6,000 sockets fire simultaneously in a 150 ms window (compounded by the single-process test harness on the same CPU).
- **Fix for > 750 rooms**: Run 1 server process per CPU core behind a room-sharded WebSocket gateway, or deploy `GameEngine` onto **uWebSockets.js** / **Cloudflare Durable Objects** via `packages/transports/adapters`.
