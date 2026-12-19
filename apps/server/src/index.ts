import { createReadStream, existsSync, statSync } from 'node:fs';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type EngineOptions, GameEngine } from '@game-platform/engine';
import { createDefaultGameRegistry } from '@game-platform/games';
import { attachWsTransport } from '@game-platform/transport-ws';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

export interface AppServerOptions {
  port?: number;
  host?: string;
  staticDir?: string;
  engineOptions?: EngineOptions;
  maxConnectionsPerIp?: number;
}

export async function startGameServer(options: AppServerOptions = {}) {
  const port = options.port ?? Number(process.env.PORT ?? 3001);
  const host = options.host ?? process.env.HOST ?? '0.0.0.0';
  const currentDir = fileURLToPath(new URL('.', import.meta.url));
  const staticDir = options.staticDir ?? resolve(currentDir, '../../web/dist');
  const startedAt = Date.now();

  const registry = createDefaultGameRegistry();
  const engine = new GameEngine(registry, options.engineOptions);

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/';

    // CORS headers for dev client on Vite port
    res.setHeader('Access-Control-Allow-Origin', '*');

    if (urlPath === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          status: 'ok',
          uptimeSec: Math.round((Date.now() - startedAt) / 1000),
          metrics: engine.getMetrics(),
        }),
      );
      return;
    }

    if (urlPath === '/api/games') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ games: registry.listMetadata() }));
      return;
    }

    if (urlPath === '/api/leaderboard/universities') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ standings: engine.getUniversityLeaderboard() }));
      return;
    }

    if (urlPath === '/api/metrics') {
      const mem = process.memoryUsage();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          metrics: engine.getMetrics(),
          memory: {
            rssMB: +(mem.rss / 1024 / 1024).toFixed(2),
            heapUsedMB: +(mem.heapUsed / 1024 / 1024).toFixed(2),
            heapTotalMB: +(mem.heapTotal / 1024 / 1024).toFixed(2),
          },
        }),
      );
      return;
    }

    // Serve built frontend static assets if present
    if (existsSync(staticDir)) {
      const safeRel = normalize(urlPath === '/' ? '/index.html' : urlPath).replace(/^(\.\.(\/|\\|$))+/, '');
      let target = join(staticDir, safeRel);
      if (!existsSync(target) || statSync(target).isDirectory()) {
        target = join(staticDir, 'index.html');
      }
      if (existsSync(target) && statSync(target).isFile()) {
        const mime = MIME_TYPES[extname(target)] ?? 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': mime });
        createReadStream(target).pipe(res);
        return;
      }
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        service: 'Kahoot-Scale Real-Time Game Platform',
        wsEndpoint: '/ws',
        healthEndpoint: '/health',
        gamesEndpoint: '/api/games',
        metricsEndpoint: '/api/metrics',
      }),
    );
  });

  const wsTransport = attachWsTransport(engine, {
    server,
    path: '/ws',
    maxConnectionsPerIp: options.maxConnectionsPerIp ?? 0,
  });

  await new Promise<void>((resolveListen) => {
    server.listen(port, host, () => resolveListen());
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;

  const stop = async () => {
    engine.shutdown();
    await wsTransport.close();
    await new Promise<void>((resolveClose, rejectClose) => {
      server.close((err) => (err ? rejectClose(err) : resolveClose()));
    });
  };

  return {
    server,
    engine,
    registry,
    port: actualPort,
    wsUrl: `ws://127.0.0.1:${actualPort}/ws`,
    httpUrl: `http://127.0.0.1:${actualPort}`,
    stop,
  };
}

// Direct CLI execution guard
const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  startGameServer()
    .then(({ httpUrl, wsUrl, stop }) => {
      console.log(`[game-server] Listening on ${httpUrl} (WS: ${wsUrl})`);
      const shutdown = async (sig: string) => {
        console.log(`\n[game-server] Received ${sig}, shutting down cleanly...`);
        await stop();
        process.exit(0);
      };
      process.on('SIGINT', () => void shutdown('SIGINT'));
      process.on('SIGTERM', () => void shutdown('SIGTERM'));
    })
    .catch((err) => {
      console.error('[game-server] Failed to start:', err);
      process.exit(1);
    });
}
