// Fake WLED JSON API: /json/state (GET/POST), /json/info, /json/eff, /json/pal.
import http from 'node:http';
import type { AddressInfo } from 'node:net';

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
}

export interface WledState {
  on: boolean;
  bri: number;
  transition: number;
  seg: WledSegment[];
}

export const WLED_EFFECTS = ['Solid', 'Blink', 'Breathe', 'Wipe', 'Wipe Random', 'Random Colors', 'Sweep', 'Dynamic', 'Colorloop', 'Rainbow'];
export const WLED_PALETTES = ['Default', '* Random Cycle', '* Color 1', '* Colors 1&2', '* Color Gradient', '* Colors Only', 'Party', 'Cloud', 'Lava', 'Ocean'];

export interface FakeWled {
  port: number;
  host: string;
  state: WledState;
  /** Every POST body received, newest last. */
  posts: unknown[];
  onChange?: (state: WledState) => void;
  close(): Promise<void>;
}

function initialState(): WledState {
  return {
    on: true,
    bri: 128,
    transition: 7,
    seg: [{ id: 0, start: 0, stop: 60, len: 60, on: true, bri: 255, col: [[255, 120, 40], [0, 0, 0], [0, 0, 0]], fx: 0, sx: 128, ix: 128, pal: 0 }],
  };
}

function applyPatch(state: WledState, body: Record<string, unknown>): void {
  if (typeof body.on === 'boolean') state.on = body.on;
  else if (body.on === 't') state.on = !state.on;
  if (typeof body.bri === 'number') state.bri = Math.max(0, Math.min(255, body.bri));
  if (typeof body.transition === 'number') state.transition = body.transition;
  if (Array.isArray(body.seg)) {
    body.seg.forEach((patch: Record<string, unknown>, i: number) => {
      const id = typeof patch.id === 'number' ? patch.id : i;
      const seg = state.seg.find((s) => s.id === id);
      if (!seg) return;
      for (const key of ['on', 'bri', 'col', 'fx', 'sx', 'ix', 'pal'] as const) {
        if (patch[key] !== undefined) (seg as unknown as Record<string, unknown>)[key] = patch[key];
      }
    });
  }
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => (data += chunk));
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

export async function startFakeWled(opts: { port?: number; host?: string } = {}): Promise<FakeWled> {
  const bindHost = opts.host ?? '127.0.0.1';
  const fake: FakeWled = {
    port: 0,
    host: '',
    state: initialState(),
    posts: [],
    close: () => Promise.resolve(),
  };

  const info = () => ({
    ver: '0.15.0',
    vid: 2412100,
    leds: { count: 60, rgbw: false, cct: false, pwr: 0, fps: 42, maxpwr: 850, maxseg: 32 },
    name: 'TV Strip',
    udpport: 21324,
    live: false,
    fxcount: WLED_EFFECTS.length,
    palcount: WLED_PALETTES.length,
    arch: 'esp32',
    brand: 'WLED',
    product: 'FOSS',
    mac: '000000000000',
  });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/json/state' && req.method === 'GET') return send(200, fake.state);
    if ((url.pathname === '/json/state' || url.pathname === '/json') && req.method === 'POST') {
      readBody(req)
        .then((raw) => {
          const body = JSON.parse(raw || '{}') as Record<string, unknown>;
          fake.posts.push(body);
          applyPatch(fake.state, body);
          fake.onChange?.(fake.state);
          send(200, body.v ? fake.state : { success: true });
        })
        .catch(() => send(400, { error: 9 }));
      return;
    }
    if (url.pathname === '/json/info') return send(200, info());
    if (url.pathname === '/json/eff') return send(200, WLED_EFFECTS);
    if (url.pathname === '/json/pal') return send(200, WLED_PALETTES);
    if (url.pathname === '/json' && req.method === 'GET')
      return send(200, { state: fake.state, info: info(), effects: WLED_EFFECTS, palettes: WLED_PALETTES });
    send(404, { error: 'not found' });
  });

  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, bindHost, resolve));
  fake.port = (server.address() as AddressInfo).port;
  fake.host = `${bindHost}:${fake.port}`;
  fake.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return fake;
}
