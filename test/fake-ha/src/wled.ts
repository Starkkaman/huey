// Fake WLED JSON API: /json/state (GET/POST), /json/info, /json/eff, /json/pal, /json/fxdata. Options: firmware
// version, segment count and length, palette list, white support; `down` makes every request fail like an
// unreachable host. A segment can be frozen (`frz`; set it in `state`); a post with frz: false unfreezes it.
// `render` gives what a segment shows. `tts` records each post's "tt"; `blackFrames` lists posts that would flash
// black (an fx change on a frozen segment without tt: 0: WLED's effect blend from the frozen frame).
// Live view like WLED's: /json/live ({"leds":["RRGGBB",…],"n":step}) and the /ws websocket (state + info JSON on
// connect and after every change; {"lv":true} starts binary 'L' frames every 40 ms). Both show `pixels()`: the whole
// strip with the global and segment brightness applied (black when off), every `step`-th LED when the strip is longer
// than `maxLiveLeds`. `wsMode` 'state' answers /ws without live frames, 'off' refuses /ws.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';

export interface WledSegment {
  id: number;
  start: number;
  stop: number;
  len: number;
  on: boolean;
  bri: number;
  col: number[][];
  fx: number;
  sx: number;
  ix: number;
  pal: number;
  c1?: number;
  c2?: number;
  c3?: number;
  o1?: boolean;
  o2?: boolean;
  o3?: boolean;
  /** Frozen (e.g. left so by Huey 0.1.5's per-LED painting): fx/pal/col show only once a post sends frz: false. */
  frz?: boolean;
}

export interface WledState {
  on: boolean;
  bri: number;
  transition: number;
  seg: WledSegment[];
}

export const WLED_EFFECTS = ['Solid', 'Blink', 'Breathe', 'Wipe', 'Wipe Random', 'Random Colors', 'Sweep', 'Dynamic', 'Colorloop', 'Rainbow', 'RSVD', 'Palette', 'Fire 2012', 'Pacifica', 'Aurora'];
/** /json/fxdata entry of the "Palette" effect (as on WLED 16); the other effects get "". */
export const WLED_PALETTE_FXDATA = 'Shift,Size,Rotation,,,Animate Shift,Animate Rotation,Anamorphic;;!;12;ix=112,c1=0,o1=1,o2=0,o3=1';
export const WLED_PALETTES = ['Default', '* Random Cycle', '* Color 1', '* Colors 1&2', '* Color Gradient', '* Colors Only', 'Party', 'Cloud', 'Lava', 'Ocean'];

export interface FakeWledOptions {
  port?: number;
  host?: string;
  /** Firmware version (default 0.15.0). */
  ver?: string;
  /** Number of segments (default 1), `leds` LEDs each, ids 0..n-1. */
  segments?: number;
  /** LEDs per segment (default 60). */
  leds?: number;
  /** Palette names served by /json/pal (default WLED_PALETTES). */
  palettes?: string[];
  /** leds.cct / leds.rgbw in /json/info. */
  cct?: boolean;
  rgbw?: boolean;
  /** Start every segment on a 3-colour gradient ("Palette" effect, speed 0, "* Color Gradient") instead of a solid
   * colour (dev and UI stacks: a strip that shows 3 stops when read back). */
  gradient?: boolean;
  /** Most LEDs the live view sends (WLED: 1024 on ESP32 over ws); longer strips send every n-th LED (default 1024). */
  maxLiveLeds?: number;
}

/** /ws behaviour: 'live' (state + live view), 'state' (state only, {"lv":true} ignored), 'off' (upgrade refused). */
export type FakeWsMode = 'live' | 'state' | 'off';

export interface FakeWled {
  port: number;
  host: string;
  state: WledState;
  /** Every POST body received on /json/state, newest last. */
  posts: unknown[];
  /** The one-call transition time ("tt") of each /json/state POST, undefined when the post has none. */
  tts: (number | undefined)[];
  /** Posts that would show black on a real WLED: an fx change on a frozen segment without tt: 0 (WLED's effect
   * blend from the frozen frame). `post` is the index in `posts`. */
  blackFrames: { post: number; seg: number }[];
  /** Every request as "METHOD /path", newest last. */
  requests: string[];
  /** What a segment's LEDs show: solid (fx 0) or Color Gradient on the Palette effect (stops evenly over 0..255,
   * LEDs evenly over 0..255, linear RGB); undefined while frozen and for anything else. */
  render(segId: number): number[][] | undefined;
  /** The whole strip as the live view shows it (RGB per LED, brightness applied, black when off). Segments other
   * than solid / Color Gradient animate over time (a moving rainbow); a frozen segment shows its first colour. */
  pixels(now?: number): number[][];
  /** When true every request is dropped (connection destroyed), like an unreachable host; open /ws sockets close. */
  down: boolean;
  /** /ws behaviour (default 'live'). */
  wsMode: FakeWsMode;
  /** /ws sockets open now, and opened in total. */
  wsOpen: number;
  wsConnects: number;
  /** Binary live frames sent over /ws in total. */
  liveFrames: number;
  onChange?: (state: WledState) => void;
  close(): Promise<void>;
}

/** Colours of the `gradient` start state: the HA entity's warm orange first, then pink and violet. */
export const WLED_GRADIENT_COLOURS = [[255, 120, 40], [255, 40, 120], [120, 40, 255]];

function initialState(segments = 1, gradient = false, palettes = WLED_PALETTES, leds = 60): WledState {
  const seg: WledSegment[] = [];
  const look = gradient
    ? { col: WLED_GRADIENT_COLOURS.map((c) => [...c]), fx: WLED_EFFECTS.indexOf('Palette'), sx: 0, pal: Math.max(0, palettes.indexOf('* Color Gradient')) }
    : { col: [[255, 120, 40], [0, 0, 0], [0, 0, 0]], fx: 0, sx: 128, pal: 0 };
  for (let id = 0; id < Math.max(1, segments); id++) {
    seg.push({ id, start: id * leds, stop: id * leds + leds, len: leds, on: true, bri: 255, ix: 128, ...look, col: look.col.map((c) => [...c]) });
  }
  return { on: true, bri: 128, transition: 7, seg };
}

/** `count` LEDs over stops [pos, r, g, b] (positions 0..255), linear RGB between neighbouring stops. */
export function spreadStops(stops: number[][], count: number): number[][] {
  const out: number[][] = [];
  for (let j = 0; j < count; j++) {
    const x = count > 1 ? (j * 255) / (count - 1) : 0;
    let k = 0;
    while (k < stops.length - 2 && x > stops[k + 1]![0]!) k++;
    const a = stops[k]!;
    const b = stops[Math.min(k + 1, stops.length - 1)]!;
    const span = b[0]! - a[0]!;
    const f = span > 0 ? Math.min(1, Math.max(0, (x - a[0]!) / span)) : 0;
    out.push([1, 2, 3].map((c) => Math.round(a[c]! + (b[c]! - a[c]!) * f)));
  }
  return out;
}

function applyPatch(state: WledState, body: Record<string, unknown>, blend: (seg: number) => void): void {
  if (typeof body.on === 'boolean') state.on = body.on;
  else if (body.on === 't') state.on = !state.on;
  if (typeof body.bri === 'number') state.bri = Math.max(0, Math.min(255, body.bri));
  if (typeof body.transition === 'number') state.transition = body.transition;
  if (Array.isArray(body.seg)) {
    body.seg.forEach((patch: Record<string, unknown>, i: number) => {
      const id = typeof patch.id === 'number' ? patch.id : i;
      const seg = state.seg.find((s) => s.id === id);
      if (!seg) return;
      if (seg.frz && typeof patch.fx === 'number' && patch.fx !== seg.fx && body.tt !== 0) blend(id);
      for (const key of ['on', 'bri', 'col', 'fx', 'sx', 'ix', 'pal', 'c1', 'c2', 'c3', 'o1', 'o2', 'o3'] as const) {
        if (patch[key] !== undefined) (seg as unknown as Record<string, unknown>)[key] = patch[key];
      }
      if (typeof patch.frz === 'boolean') seg.frz = patch.frz;
    });
  }
}

function readBuffer(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export async function startFakeWled(opts: FakeWledOptions = {}): Promise<FakeWled> {
  const bindHost = opts.host ?? '127.0.0.1';
  const ver = opts.ver ?? '0.15.0';
  const palettes = opts.palettes ?? WLED_PALETTES;
  const fake: FakeWled = {
    port: 0,
    host: '',
    state: initialState(opts.segments, opts.gradient, palettes, opts.leds),
    posts: [],
    tts: [],
    blackFrames: [],
    requests: [],
    render: () => undefined,
    pixels: () => [],
    down: false,
    wsMode: 'live',
    wsOpen: 0,
    wsConnects: 0,
    liveFrames: 0,
    close: () => Promise.resolve(),
  };
  fake.render = (segId) => {
    const seg = fake.state.seg.find((s) => s.id === segId);
    if (!seg || seg.frz) return undefined;
    const count = seg.stop - seg.start;
    if (seg.fx === 0) return Array.from({ length: count }, () => [...(seg.col[0] ?? [0, 0, 0])]);
    if (seg.fx !== WLED_EFFECTS.indexOf('Palette')) return undefined;
    if (seg.pal === palettes.indexOf('* Color Gradient')) return spreadStops(seg.col.slice(0, 3).map((c, i) => [i * 127.5, ...c]), count);
    return undefined;
  };

  fake.pixels = (now = Date.now()) => {
    const total = fake.state.seg.reduce((m, s) => Math.max(m, s.stop), 0);
    const out = Array.from({ length: total }, () => [0, 0, 0]);
    if (!fake.state.on) return out;
    for (const seg of fake.state.seg) {
      if (!seg.on) continue;
      const count = seg.stop - seg.start;
      const shown = seg.frz
        ? Array.from({ length: count }, () => [...(seg.col[0] ?? [0, 0, 0])])
        : (fake.render(seg.id) ?? rainbow(count, now, seg.sx));
      const k = (fake.state.bri / 255) * (seg.bri / 255);
      shown.forEach((c, i) => (out[seg.start + i] = c.slice(0, 3).map((x) => Math.round(x * k))));
    }
    return out;
  };
  const maxLive = Math.max(1, opts.maxLiveLeds ?? 1024);
  /** Every step-th LED of the strip (WLED: n = ((used - 1) / max) + 1). */
  const livePixels = () => {
    const all = fake.pixels();
    const step = Math.floor((all.length - 1) / maxLive) + 1;
    return { step, leds: all.filter((_, i) => i % step === 0) };
  };

  const info = () => ({
    ver,
    vid: 2412100,
    uptime: 86400,
    leds: { count: (opts.leds ?? 60) * fake.state.seg.length, rgbw: opts.rgbw ?? false, cct: opts.cct ?? false, pwr: 0, fps: 42, maxpwr: 850, maxseg: 32 },
    name: 'TV Strip',
    udpport: 21324,
    live: false,
    fxcount: WLED_EFFECTS.length,
    palcount: palettes.length,
    arch: 'esp32',
    brand: 'WLED',
    product: 'FOSS',
    mac: '000000000000',
  });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (fake.down) {
      req.socket.destroy();
      return;
    }
    fake.requests.push(`${req.method} ${url.pathname}`);
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/json/state' && req.method === 'GET') return send(200, fake.state);
    if ((url.pathname === '/json/state' || url.pathname === '/json') && req.method === 'POST') {
      readBuffer(req)
        .then((raw) => {
          const body = JSON.parse(raw.toString('utf8') || '{}') as Record<string, unknown>;
          fake.posts.push(body);
          fake.tts.push(typeof body.tt === 'number' ? body.tt : undefined);
          const post = fake.posts.length - 1;
          applyPatch(fake.state, body, (seg) => fake.blackFrames.push({ post, seg }));
          fake.onChange?.(fake.state);
          pushState();
          send(200, body.v ? fake.state : { success: true });
        })
        .catch(() => send(400, { error: 9 }));
      return;
    }
    if (url.pathname === '/json/info') return send(200, info());
    if (url.pathname === '/json/live') {
      const { step, leds } = livePixels();
      return send(200, { leds: leds.map((c) => c.map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase()), n: step });
    }
    if (url.pathname === '/json/eff') return send(200, WLED_EFFECTS);
    if (url.pathname === '/json/pal') return send(200, palettes);
    if (url.pathname === '/json/fxdata') return send(200, WLED_EFFECTS.map((e) => (e === 'Palette' ? WLED_PALETTE_FXDATA : '')));
    if (url.pathname === '/json' && req.method === 'GET') return send(200, { state: fake.state, info: info(), effects: WLED_EFFECTS, palettes });
    send(404, { error: 'not found' });
  });

  // /ws: WLED's websocket. Full state + info on connect and after every change; {"lv":true} makes this socket the
  // live-view client (one at a time, the last asker wins, like WLED) with an 'L' frame every 40 ms.
  const wss = new WebSocketServer({ noServer: true });
  let liveClient: WebSocket | null = null;
  let liveTimer: NodeJS.Timeout | null = null;
  const fullJson = () => JSON.stringify({ state: fake.state, info: info() });
  function pushState() {
    for (const c of wss.clients) if (c.readyState === c.OPEN) c.send(fullJson());
  }
  const sendLive = () => {
    if (!liveClient || liveClient.readyState !== liveClient.OPEN || fake.wsMode !== 'live') return;
    const { leds } = livePixels();
    const buf = Buffer.alloc(2 + leds.length * 3);
    buf[0] = 0x4c; // 'L'
    buf[1] = 1; // 1D
    leds.forEach((c, i) => buf.set(c, 2 + i * 3));
    liveClient.send(buf);
    fake.liveFrames++;
  };
  server.on('upgrade', (req, socket, head) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (fake.down || fake.wsMode === 'off' || pathname !== '/ws') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      fake.wsOpen++;
      fake.wsConnects++;
      ws.send(fullJson());
      ws.on('message', (raw, binary) => {
        if (binary) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(raw)) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.lv === true && fake.wsMode === 'live') {
          liveClient = ws;
          liveTimer ??= setInterval(sendLive, 40);
        } else if (msg.lv === false && liveClient === ws) liveClient = null;
      });
      ws.once('close', () => {
        fake.wsOpen--;
        if (liveClient === ws) liveClient = null;
        if (!liveClient && liveTimer) {
          clearInterval(liveTimer);
          liveTimer = null;
        }
      });
    });
  });
  // `down` also drops open sockets (checked every 50 ms).
  const downWatch = setInterval(() => {
    if (fake.down) for (const c of wss.clients) c.terminate();
  }, 50);

  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, bindHost, resolve));
  fake.port = (server.address() as AddressInfo).port;
  fake.host = `${bindHost}:${fake.port}`;
  fake.close = () =>
    new Promise<void>((resolve) => {
      clearInterval(downWatch);
      if (liveTimer) clearInterval(liveTimer);
      for (const c of wss.clients) c.terminate();
      wss.close();
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return fake;
}

/** A rainbow over `count` LEDs that moves with time (one lap every ~2 s at speed 128). */
function rainbow(count: number, now: number, sx: number): number[][] {
  const shift = ((now / 1000) * 180 * Math.max(1, sx)) / 128;
  return Array.from({ length: count }, (_, i) => {
    const h = (((i * 360) / Math.max(1, count) + shift) % 360 + 360) % 360;
    const f = (n: number) => {
      const k = (n + h / 60) % 6;
      return Math.round(255 * (1 - Math.max(0, Math.min(k, 4 - k, 1))));
    };
    return [f(5), f(3), f(1)];
  });
}
