# ساحة نبض — Modular Real-Time Party Game Platform

A transport-agnostic, authoritative real-time party game engine built from scratch over raw WebSockets (TypeScript end-to-end) with an Arabic RTL interface (`lang="ar" dir="rtl"`), Thmanyah typography, and live university competition across 15 Saudi universities. Engineered for **8-player party rooms** in the UI while scaling cleanly to **100+ players in a single round** and **500+ concurrent rooms (4,000+ live sockets)** on a single Node.js process.

## Highlights

- **100% Transport-Agnostic Engine**: Core engine (`packages/engine`) has **zero** dependency on any WebSocket library or runtime. Ready-to-use adapters are included for **Node `ws`**, **Bun**, **Deno**, **Cloudflare Durable Objects**, and **uWebSockets.js**.
- **Modular Game Plugin SDK (`GameModule`)**: Register any new game without touching networking or room lifecycle. Ships with **3 deterministic Arabic minigames**:
  1. **موقف الوقت** (`time-stopper`): Precision stopwatch countdown (4.0 s – 6.0 s target) where players press `Space` or click to stop as close to `0.000 s` as possible under latency-compensated server timing.
  2. **اصحَ في المحاضرة** (`stay-awake`): 4-pad speed reflex choice (`1`–`4` keyboard shortcuts; secret answer key stays strictly server-side until `ROUND_RESULTS`).
  3. **أغلق التبويبات المشتّتة** (`close-tabs`): Multi-action 3×3 seeded browser window frame with Lucide line icons, `uni.edu` lecture-tab penalties, and mid-round reconnect progress restoration.
- **Pre-Entry Identity & 15 Saudi Universities**: Players choose their nickname and one of **15 Saudi universities** (with locally bundled official logos in `apps/web/public/universities/`) before entering. Every point scored in any round accumulates on the server's live **University Points Leaderboard** (`GET /api/leaderboard/universities`).
- **Editorial Arabic RTL UI**: Warm Lecture-Hall Paper palette (`#f7f4ee` ground, `#1f1b16` ink, `#c9441e` vermilion accent) paired with locally served **Thmanyah Serif Text** (display & copy) and **Thmanyah Sans** (digital UI labels & telemetry), fixed **8-player** room cap, interactive **rounds slider (1–12)**, zero-flash surgical DOM patching, and a collapsible **مختبر الشبكة** (Network Bench) footer drawer.
- **Authoritative Server & Failure Survival**: Server owns clocks, round seeds, timers, and scores (no browser is host). Includes NTP-style clock sync (`≤ 5 ms` error across 40 ms vs 400 ms RTT), verified-RTT fair answer clamping, hard round-close cutoff, 256-bit `sessionToken` reconnect with ordered zero-duplicate ring-buffer replay (`seq`/`lastSeq`), duplicate-tab session takeover (`4001`), token-bucket flood eviction (`1008`), and backpressure protection.

## Monorepo Layout

```text
packages/
  protocol/               Shared wire protocol types (incl. universityId), Mulberry32 PRNG, strict validator
  engine/                 Zero-dependency GameEngine, Room state machine, EventLog, RateLimiter, University Leaderboard
  games/                  Modular GameModule plugins (time-stopper, stay-awake, close-tabs) + GameRegistry
  transports/
    ws/                   Production Node.js `ws` adapter (maxPayload, IP caps, raw RFC 6455)
    adapters/             Pluggable adapters for Bun, Deno, Cloudflare Durable Objects, and uWebSockets.js
apps/
  server/                 Runnable HTTP + WebSocket server (`/ws`, `/health`, `/api/metrics`, `/api/games`, `/api/leaderboard/universities`)
  web/                    Arabic RTL Vite + TypeScript client (Thmanyah fonts, 15 Saudi university logos, Network Bench drawer)
tests/
  unit/                   Vitest suite (8 tests: clock sync, fair timing, anti-cheat, 100-player room, Time Stopper, adapters)
  chaos/                  Live WebSocket chaos harness (creator drop, Wi-Fi drop, late answer, restart, flood)
  loadtest/               Real WebSocket load tester (100 players/room, 500 rooms × 8, breaking-point probe)
docs/
  ARCHITECTURE.md         System diagram, state ownership, wire protocol, sequence diagram, multi-server scaling
  FAILURE_AND_SECURITY.md Anti-cheat attack matrix, chaos test log, and measured benchmark tables
  DEPLOYING_TRANSPORTS.md Guide for deploying on Node ws, Bun, Deno, uWebSockets.js, or Cloudflare Durable Objects
```

## Quick Start

```bash
# 1. Install dependencies & build all packages + web UI
npm install
npm run build

# 2. Start the production server (serves WebSocket /ws, REST APIs, and Arabic Web UI on port 3001)
npm start
# Open http://localhost:3001 in multiple browser tabs!

# Development mode (hot reload server + Vite dev server on 5173):
npm run dev:server
npm run dev:web
```

## Running Tests & Benchmarks

```bash
# Unit & anti-cheat test suite (Vitest — 8/8 tests)
npm test

# Live WebSocket chaos survival suite (5/5 scenarios)
npm run test:chaos

# 100 players in 1 single room (real WebSockets, isolated server)
npx tsx tests/loadtest/run-loadtest.ts --scenario=single-room-100 --isolated

# 500 concurrent rooms × 8 players = 4,000 live sockets
npx tsx tests/loadtest/run-loadtest.ts --scenario=500-rooms-8 --isolated

# Breaking-point probe (500 -> 750 -> 1000 rooms)
npm run loadtest:break
```

## Measured Performance Summary (Isolated Server Process)

| Scenario | Concurrent Sockets | Input-ACK p50 / p99 | Broadcast Lag p50 / p99 | Server Heap / Room | Errors |
| --- | ---: | ---: | ---: | ---: | ---: |
| **1 Room × 100 Players** | 100 | **0.59 ms / 4.06 ms** | **12 ms / 15 ms** | 972.8 KB (9.7 KB/player) | 0 |
| **500 Rooms × 8 Players** | 4,000 | **114.0 ms / 179.7 ms** | **0 ms / 4 ms** | **51.34 KB / room** | 0 |
| **750 Rooms × 8 Players (Breaking Point)** | 6,000 | **153.3 ms / 242.3 ms** | **0 ms / 3 ms** | **57.10 KB / room** | 0 |

See [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md), [docs/FAILURE_AND_SECURITY.md](./docs/FAILURE_AND_SECURITY.md), and [docs/DEPLOYING_TRANSPORTS.md](./docs/DEPLOYING_TRANSPORTS.md) for deep technical details.
