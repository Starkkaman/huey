// HTTP server: serves the built web app and the browser websocket at /api/ws; wires HA → live model → hub,
// and hub intents → rate limiter → drivers → HA.
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { builtinRegistry, isWledDriver, type DriverContext, type DriverRegistry } from './drivers/index.js';
import { segmentOf } from './drivers/wled.js';
import { UserDrivers } from './drivers/user/index.js';
import { EffectRegistry } from './effects.js';
import { Engine } from './engine/index.js';
import { haHttpBase, haImageFetcher } from './engine/ha-http.js';
import { Sources } from './engine/sources.js';
import { HaClient } from './ha.js';
import type { HaState } from './ha-types.js';
import { Hub } from './hub.js';
import { requestAllowed, upgradeRoute } from './ingress.js';
import { RateLimiter, systemClock, type Clock } from './limiter.js';
import { Live } from './live.js';
import { LiveFeed, type LiveFeedOptions } from './live-feed.js';
import { log } from './log.js';
import type { RegistrySnapshot } from './model.js';
import { DEFAULT_MIN_INTERVAL_MS } from './settings.js';
import { Store } from './store.js';

export interface AppOptions {
  port: number;
  host?: string;
  haUrl: string;
  haToken: string;
  webDir: string;
  dataDir?: string;
  /** Allow any client (development). Otherwise only the Supervisor ingress proxy and loopback. */
  dev?: boolean;
  clock?: Clock;
  /** Custom driver registry (defaults to the built-ins). */
  drivers?: DriverRegistry;
  /** User drivers folder (*.yaml, *.mjs); none loaded when absent. */
  driversDir?: string;
  /** JS user driver apply() timeout in ms (default 5000). */
  driverTimeoutMs?: number;
  /** Global engine cap (commands/s across non-WLED lights, default 8). */
  enginePerSecond?: number;
  /** Live LED feed timings (tests). */
  liveFeed?: LiveFeedOptions;
}

export interface App {
  port: number;
  ha: HaClient;
  live: Live;
  store: Store;
  limiter: RateLimiter;
  effects: EffectRegistry;
  engine: Engine;
  sources: Sources;
  drivers: DriverRegistry;
  userDrivers: UserDrivers | null;
  liveFeed: LiveFeed;
  close(): Promise<void>;
}

const REGISTRY_EVENTS = ['area_registry_updated', 'device_registry_updated', 'entity_registry_updated'];
const FAIL_TOAST_MS = 250; // failures this close together make one toast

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
  const clock = opts.clock ?? systemClock;
  const dev = opts.dev ?? false;
  const store = new Store(opts.dataDir);
  await store.load();

  const ha = new HaClient({ url: opts.haUrl, token: opts.haToken });
  const drivers = opts.drivers ?? builtinRegistry();
  const effects = new EffectRegistry();
  const sources = new Sources({
    settings: () => store.data.settings,
    now: () => clock.now(),
    fetchImage: haImageFetcher(haHttpBase(opts.haUrl), opts.haToken),
  });

  // ctx, live, limiter and hub refer to each other only inside callbacks, so declaration order is free.
  const ctx: DriverContext = {
    light: (id) => live.modelLight(id),
    callService: (domain, service, data, target) => ha.callService(domain, service, data, target),
    driverFor: (id) => live.driverFor(id),
    fetch: (...a) => fetch(...a),
    log,
  };
  const live: Live = new Live({ drivers, ctx: () => ctx, settings: () => store.data.settings, stops: () => store.data.stops });

  const intervalFor = (lightId: string) => {
    const rl = store.data.settings.rateLimits;
    const driver = live.driverFor(lightId);
    return rl.lights[lightId] ?? (driver ? rl.drivers[driver.id] : undefined) ?? driver?.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
  };
  // Failed commands: one toast per burst (an action on many lights), naming the lights and what to do.
  const failed = new Map<string, string>();
  let failTimer: ReturnType<typeof setTimeout> | undefined;
  const failToast = () => {
    failTimer = undefined;
    const names = [...failed.keys()].map((id) => live.light(id)?.name ?? id), why = [...new Set(failed.values())];
    failed.clear();
    if (!names.length) return;
    hub.toast(
      names.length === 1
        ? `${names[0]} didn't respond (${why[0]}). Check it's powered and online in Home Assistant.`
        : `${names.length} lights didn't respond: ${names.slice(0, 3).join(', ')}${names.length > 3 ? '…' : ''}. Check they're powered and online in Home Assistant.`,
    );
  };
  const limiter = new RateLimiter({
    clock,
    intervalFor,
    send: async (cmd) => {
      const driver = live.driverFor(cmd.lightId);
      if (!driver) throw new Error('no driver for this light');
      await driver.apply(cmd, ctx);
    },
    onError: (cmd, err) => {
      log.warn(`command for ${cmd.lightId} failed: ${err.message}`);
      if (!ha.connected) return; // HA down: the browsers' banner says so, no toast per light
      failed.set(cmd.lightId, err.message);
      failTimer ??= setTimeout(failToast, FAIL_TOAST_MS);
    },
  });
  let states = new Map<string, HaState>();
  const userDrivers = opts.driversDir
    ? new UserDrivers({
        dir: opts.driversDir,
        registry: drivers,
        host: { settings: () => store.data.settings, state: (id) => states.get(id) },
        lightsFor: (driverId) => live.lightIds().filter((id) => live.driverFor(id)?.id === driverId),
        onToast: (text) => hub.toast(text),
        onChange: () => hub.driversChanged(),
        ...(opts.driverTimeoutMs !== undefined ? { timeoutMs: opts.driverTimeoutMs } : {}),
      })
    : null;
  const hub: Hub = new Hub({
    live,
    limiter,
    effects,
    store,
    clock,
    callService: (d, s, data, target) => ha.callService(d, s, data, target),
    ...(userDrivers ? { drivers: userDrivers } : {}),
    sources,
    onSettings: () => sources.refreshList(),
    haConnected: () => ha.connected,
  });
  // User drivers match before the built-ins; load them before the first model build.
  if (userDrivers) await userDrivers.load();

  // WLED strips (drivers/wled.ts): toasts, caps refresh, read-back of stops while browsers are connected.
  const wled = drivers.list().find(isWledDriver);
  let browsers = 0;
  wled?.bind(
    {
      toast: (text, kind) => hub.toast(text, kind),
      stopsOf: (id) => store.data.stops[id],
      publishStops: (id, stops) => {
        store.update({ stops: { ...store.data.stops, [id]: stops } }).catch((err: Error) => log.error(`store: ${err.message}`));
        live.refresh();
      },
      refresh: () => live.refresh(),
    },
    ctx,
  );
  ha.on('connected', () => wled?.reset());

  // Effects engine: runs keep going without browsers and resume after a restart.
  const engine = new Engine({
    clock,
    effects,
    lights: { light: (id) => live.light(id), driverId: (id) => live.driverFor(id)?.id, intervalFor },
    limiter,
    sources,
    ...(wled ? { native: (id: string, fx: Parameters<typeof wled.nativeEffect>[1]) => wled.nativeEffect(id, fx, ctx) } : {}),
    storedStops: (id) => store.data.stops[id],
    settings: () => store.data.settings,
    persist: (runs) => void store.update({ effects: runs }).catch((err: Error) => log.error(`store: ${err.message}`)),
    toast: (text) => hub.toast(text),
    ...(opts.enginePerSecond !== undefined ? { perSecond: opts.enginePerSecond } : {}),
  });
  engine.restore(store.data.effects);

  let registryTimer: NodeJS.Timeout | null = null;
  const loadRegistry = async () => {
    const [areas, devices, entities, configEntries] = await Promise.all([
      ha.listAreas(),
      ha.listDevices(),
      ha.listEntities(),
      ha.listConfigEntries(),
    ]);
    const reg: RegistrySnapshot = { areas, devices, entities, configEntries };
    live.setRegistry(reg);
  };
  const reloadRegistrySoon = () => {
    if (registryTimer) return;
    registryTimer = setTimeout(() => {
      registryTimer = null;
      void loadRegistry().catch((err: Error) => log.error(`registry reload failed: ${err.message}`));
    }, 1000);
  };

  ha.on('connected', () => {
    log.info(`connected to Home Assistant ${ha.haVersion}`);
    hub.haLink(true);
    void loadRegistry().catch((err: Error) => log.error(`registry load failed: ${err.message}`));
  });
  ha.on('disconnected', () => {
    log.warn('disconnected from Home Assistant');
    hub.haLink(false);
  });
  ha.on('auth_invalid', (err: Error) => log.error(`Home Assistant rejected the token: ${err.message}`));
  ha.on('error', (err: Error) => log.debug(`HA socket error: ${err.message}`));

  await ha.subscribeEntities((all, changed) => {
    states = all;
    live.setStates(all, changed);
    sources.setStates(all, changed);
  });
  for (const ev of REGISTRY_EVENTS) await ha.subscribeEvents(ev, reloadRegistrySoon);

  const server = http.createServer((req, res) => {
    if (!requestAllowed(req, dev)) {
      res.writeHead(403, { 'content-type': 'text/plain' }).end('forbidden');
      return;
    }
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (pathname === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, ha: ha.connected }));
      return;
    }
    serveStatic(opts.webDir, req, res).catch((err: Error) => {
      log.error(`static: ${err.message}`);
      if (!res.headersSent) res.writeHead(500).end();
    });
  });

  // Live LED feed (/api/live, docs/PROTOCOL.md → Live LED feed): WLED lights by their host and segment.
  const liveFeed = new LiveFeed(
    {
      resolve: (id) => {
        if (!live.ready) return 'pending';
        const l = live.modelLight(id);
        if (!l) return { kind: 'unknown' };
        if (l.platform !== 'wled' || !l.wledHost || l.members) return { kind: 'not_wled' };
        const seg = segmentOf(l);
        return seg !== undefined ? { kind: 'wled', host: l.wledHost, seg } : { kind: 'wled', host: l.wledHost };
      },
    },
    { clock, ...opts.liveFeed },
  );

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const route = upgradeRoute(req, dev);
    if (!route) {
      socket.destroy();
      return;
    }
    if (route === 'live') {
      const entityId = new URL(req.url ?? '/', 'http://localhost').searchParams.get('entity_id') ?? '';
      wss.handleUpgrade(req, socket, head, (ws: WebSocket) => liveFeed.attach(ws, entityId));
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
      hub.attach(ws);
      wled?.setClients(++browsers);
      ws.once('close', () => wled?.setClients(--browsers));
    });
  });

  await new Promise<void>((resolve) => server.listen(opts.port, opts.host ?? '0.0.0.0', resolve));
  const port = (server.address() as AddressInfo).port;
  log.info(`Huey listening on :${port}${dev ? ' (dev: all clients allowed)' : ''}`);

  // Connect in the background; HA may not be reachable yet.
  void ha.connectWithRetry().catch((err: Error) => log.error(`giving up on HA: ${err.message}`));

  return {
    port,
    ha,
    live,
    store,
    limiter,
    effects,
    engine,
    sources,
    drivers,
    userDrivers,
    liveFeed,
    close: async () => {
      liveFeed.close();
      if (registryTimer) clearTimeout(registryTimer);
      engine.close();
      limiter.close();
      clearTimeout(failTimer);
      wled?.close();
      hub.close();
      ha.close();
      wss.close();
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
}
