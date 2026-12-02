// HTTP server: serves the built web app and the browser websocket at /api/ws.
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { HaClient, type HaState } from './ha.js';
import { log } from './log.js';
import { buildModel, type Model, type RegistrySnapshot } from './model.js';
import { Store } from './store.js';

export interface AppOptions {
  port: number;
  host?: string;
  haUrl: string;
  haToken: string;
  webDir: string;
  dataDir?: string;
}

export interface App {
  port: number;
  ha: HaClient;
  model(): Model | null;
  close(): Promise<void>;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

async function serveStatic(webDir: string, req: http.IncomingMessage, res: http.ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  let rel = decodeURIComponent(url.pathname);
  if (rel.endsWith('/')) rel += 'index.html';
  const root = path.resolve(webDir);
  let file = path.resolve(root, '.' + rel);
  if (file !== root && !file.startsWith(root + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  try {
    if (!(await stat(file)).isFile()) throw new Error('not a file');
  } catch {
    // SPA fallback for paths without an extension.
    if (path.extname(file)) {
      res.writeHead(404).end('not found');
      return;
    }
    file = path.join(root, 'index.html');
    try {
      await stat(file);
    } catch {
      res.writeHead(503, { 'content-type': 'text/plain' }).end('web app not built (run npm run build)');
      return;
    }
  }
  res.writeHead(200, {
    'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
    'cache-control': file.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  createReadStream(file).pipe(res);
}

export async function startApp(opts: AppOptions): Promise<App> {
  const store = new Store(opts.dataDir);
  await store.load();

  const ha = new HaClient({ url: opts.haUrl, token: opts.haToken });
  let registry: RegistrySnapshot | null = null;
  let states = new Map<string, HaState>();
  let model: Model | null = null;
  const browsers = new Set<WebSocket>();

  const broadcast = () => {
    if (!model) return;
    const msg = JSON.stringify({ type: 'model', model });
    for (const b of browsers) b.send(msg);
  };
  let pushTimer: NodeJS.Timeout | null = null;
  const rebuild = () => {
    if (!registry) return;
    model = buildModel(registry, states);
    if (!pushTimer)
      pushTimer = setTimeout(() => {
        pushTimer = null;
        broadcast();
      }, 50);
  };

  const loadRegistry = async () => {
    const [areas, devices, entities, configEntries] = await Promise.all([
      ha.listAreas(),
      ha.listDevices(),
      ha.listEntities(),
      ha.listConfigEntries(),
    ]);
    registry = { areas, devices, entities, configEntries };
    rebuild();
  };

  ha.on('connected', () => {
    log.info(`connected to Home Assistant ${ha.haVersion}`);
    void loadRegistry().catch((err: Error) => log.error(`registry load failed: ${err.message}`));
  });
  ha.on('disconnected', () => log.warn('disconnected from Home Assistant'));
  ha.on('auth_invalid', (err: Error) => log.error(`Home Assistant rejected the token: ${err.message}`));
  ha.on('error', (err: Error) => log.debug(`HA socket error: ${err.message}`));

  await ha.subscribeEntities((all, changed) => {
    states = all;
    if (changed.some((id) => id.startsWith('light.') || id === 'sun.sun')) rebuild();
  });

  const server = http.createServer((req, res) => {
    if (req.url === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, ha: ha.connected }));
      return;
    }
    serveStatic(opts.webDir, req, res).catch((err: Error) => {
      log.error(`static: ${err.message}`);
      if (!res.headersSent) res.writeHead(500).end();
    });
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (!pathname.endsWith('/api/ws')) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      browsers.add(ws);
      ws.on('close', () => browsers.delete(ws));
      ws.send(JSON.stringify({ type: 'hello', version: '0.1.0', ha: ha.connected }));
      if (model) ws.send(JSON.stringify({ type: 'model', model }));
      ws.on('message', (raw) => {
        // Intents arrive in task 2; for now only ping.
        try {
          const msg = JSON.parse(String(raw)) as { type?: string };
          if (msg.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
        } catch {
          /* ignore malformed */
        }
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(opts.port, opts.host ?? '0.0.0.0', resolve));
  const port = (server.address() as AddressInfo).port;
  log.info(`Huey listening on :${port}`);

  // Connect in the background; HA may not be reachable yet.
  void ha.connectWithRetry().catch((err: Error) => log.error(`giving up on HA: ${err.message}`));

  return {
    port,
    ha,
    model: () => model,
    close: async () => {
      if (pushTimer) clearTimeout(pushTimer);
      ha.close();
      for (const b of browsers) b.terminate();
      wss.close();
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
}
