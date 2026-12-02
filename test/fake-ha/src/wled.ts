// Fake WLED JSON API: /json/state (GET/POST), /json/info, /json/eff, /json/pal, /json/palx?page=N (8 per page),
// /json/fxdata, /upload (multipart file upload, e.g. custom palette files palette0..9.json) and GET of uploaded
// files. Options: firmware version, segment count and length, palette list, white support, custom palette ids
// (`paletteIds`: "legacy" 255 - N as on 0.14/0.15, or "wled16" 200 + N with unknown palette ids answered as 0);
// `down` makes every request fail like an unreachable host. Per-LED writes ("i": [r,g,b] lists, hex strings,
// index ranges) freeze the segment (`frz`, the first freeze fills it black) and are kept in `painted`; `render`
// gives what a segment shows (painted while frozen: fx/pal/col changes show only once a post sends frz: false).
// `tts` records each post's "tt"; `blackFrames` lists posts that would flash black. `uptime` is /json/info's
// seconds since start; `restart()` reboots like WLED (painted LEDs and freezes forgotten, start state, uptime 0).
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
  c1?: number;
  c2?: number;
  c3?: number;
  o1?: boolean;
  o2?: boolean;
  o3?: boolean;
  /** Frozen: set by a per-LED ("i") write, cleared by frz: false. */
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
  /** Firmware version (default 0.15.0). /json/info has `cpalcount` (custom palettes) from 0.14 on. */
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
  /** Custom palette ids: "legacy" (255 - N, WLED 0.14/0.15) or "wled16" (200 + N; a `pal` that is neither a
   * built-in nor a loaded custom palette is answered as 0). Default: "wled16" from version 16, else "legacy". */
  paletteIds?: 'legacy' | 'wled16';
}

export interface FakeWledUpload {
  name: string;
  content: string;
}

export interface FakeWled {
  port: number;
  host: string;
  state: WledState;
  /** Every POST body received on /json/state, newest last. */
  posts: unknown[];
  /** The one-call transition time ("tt") of each /json/state POST, undefined when the post has none. */
  tts: (number | undefined)[];
  /** Frames that would show black on a real WLED: `unpainted` = a frozen segment still has LEDs from the black
   * fill of its first freeze after a post; `blend` = a post changed fx of a frozen segment without tt: 0 (WLED's effect blend). `post`
   * is the index in `posts`. */
  blackFrames: { post: number; seg: number; reason: 'unpainted' | 'blend' }[];
  /** Every file received on /upload, newest last. */
  uploads: FakeWledUpload[];
  /** Uploaded files by name (without the leading slash). */
  files: Map<string, string>;
  /** Every request as "METHOD /path", newest last. */
  requests: string[];
  /** LED colours painted with "i" per segment id (black where unpainted; kept until the next freeze). */
  painted: Map<number, number[][]>;
  /** What a segment's LEDs show: painted while frozen, else solid (fx 0), Color Gradient or a custom palette on the
   * Palette effect (stops evenly over 0..255, LEDs evenly over 0..255, linear RGB); undefined for anything else. */
  render(segId: number): number[][] | undefined;
  /** When true every request is dropped (connection destroyed), like an unreachable host. */
  down: boolean;
  /** /json/info uptime in seconds (default 86400; 0 after restart()). */
  uptime: number;
  /** Reboot: the start state again (no segment frozen, painted LEDs gone), uptime 0. */
  restart(): void;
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

function versionAtLeast(ver: string, major: number, minor: number): boolean {
  const [a = 0, b = 0] = ver.split('.').map((x) => parseInt(x, 10) || 0);
  return a > major || (a === major && b >= minor);
}

/** WLED's "i" list on a segment's LEDs: a bare colour ([r,g,b] or "RRGGBB") paints the LED after the previous one;
 * one integer before a colour sets that LED; two integers [start, stop) paint a range. */
export function paintLeds(leds: number[][], list: unknown[]): void {
  let start = 0;
  let stop = 0;
  let set = 0;
  for (const x of list) {
    if (typeof x === 'number') {
      if (!set) start = Math.abs(Math.trunc(x));
      else stop = Math.abs(Math.trunc(x));
      set++;
      continue;
    }
    let c = [0, 0, 0];
    if (Array.isArray(x)) c = [0, 1, 2].map((k) => Number(x[k]) || 0);
    else if (typeof x === 'string' && /^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(x)) c = [0, 2, 4].map((k) => parseInt(x.slice(k, k + 2), 16));
    if (set < 2 || stop <= start) stop = start + 1;
    while (start < stop) {
      if (start < leds.length) leds[start] = [...c];
      start++;
    }
    set = 0;
  }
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

/** Black-frame bookkeeping of applyPatch: LEDs not painted since the first freeze, and where to report. */
interface BlackTrack {
  unpainted: Map<number, Set<number>>;
  report: (seg: number, reason: 'unpainted' | 'blend') => void;
}

function applyPatch(state: WledState, body: Record<string, unknown>, validPal: (pal: number) => boolean = () => true, painted = new Map<number, number[][]>(), black?: BlackTrack): void {
  if (typeof body.on === 'boolean') state.on = body.on;
  else if (body.on === 't') state.on = !state.on;
  if (typeof body.bri === 'number') state.bri = Math.max(0, Math.min(255, body.bri));
  if (typeof body.transition === 'number') state.transition = body.transition;
  if (Array.isArray(body.seg)) {
    body.seg.forEach((patch: Record<string, unknown>, i: number) => {
      const id = typeof patch.id === 'number' ? patch.id : i;
      const seg = state.seg.find((s) => s.id === id);
      if (!seg) return;
      if (seg.frz && typeof patch.fx === 'number' && patch.fx !== seg.fx && body.tt !== 0) black?.report(id, 'blend');
      for (const key of ['on', 'bri', 'col', 'fx', 'sx', 'ix', 'pal', 'c1', 'c2', 'c3', 'o1', 'o2', 'o3'] as const) {
        if (patch[key] !== undefined) (seg as unknown as Record<string, unknown>)[key] = patch[key];
      }
      if (typeof patch.pal === 'number' && !validPal(patch.pal)) seg.pal = 0;
      if (typeof patch.frz === 'boolean') seg.frz = patch.frz;
      if (Array.isArray(patch.i)) {
        // As WLED: the first per-LED write freezes the segment and clears it to black.
        const len = seg.stop - seg.start;
        if (!seg.frz || !painted.has(id)) {
          painted.set(id, Array.from({ length: len }, () => [0, 0, 0]));
          black?.unpainted.set(id, new Set(Array.from({ length: len }, (_, j) => j)));
        }
        seg.frz = true;
        paintLeds(painted.get(id)!, patch.i as unknown[]);
        const marks: number[][] = Array.from({ length: len }, () => [-1]);
        paintLeds(marks, patch.i as unknown[]);
        const left = black?.unpainted.get(id);
        marks.forEach((m, j) => { if (m[0] !== -1) left?.delete(j); });
      }
      if (patch.frz === false) black?.unpainted.delete(id);
      if (seg.frz && black?.unpainted.get(id)?.size) black.report(id, 'unpainted');
    });
  }
}

/** Files of a multipart/form-data body (enough for WLED's /upload: parts with a filename). */
export function parseMultipart(body: Buffer, contentType: string): FakeWledUpload[] {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundary = m?.[1] ?? m?.[2];
  if (!boundary) return [];
  const out: FakeWledUpload[] = [];
  for (const part of body.toString('latin1').split(`--${boundary}`)) {
    const split = part.indexOf('\r\n\r\n');
    if (split < 0) continue;
    const name = /filename="([^"]*)"/i.exec(part.slice(0, split))?.[1];
    if (name === undefined) continue;
    const content = Buffer.from(part.slice(split + 4).replace(/\r\n$/, ''), 'latin1').toString('utf8');
    out.push({ name: name.replace(/^\//, ''), content });
  }
  return out;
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
  const style = opts.paletteIds ?? (versionAtLeast(ver, 16, 0) ? 'wled16' : 'legacy');
  const unpainted = new Map<number, Set<number>>();
  const fake: FakeWled = {
    port: 0,
    host: '',
    state: initialState(opts.segments, opts.gradient, palettes, opts.leds),
    posts: [],
    tts: [],
    blackFrames: [],
    uploads: [],
    files: new Map(),
    requests: [],
    painted: new Map(),
    render: () => undefined,
    down: false,
    uptime: 86400,
    restart: () => undefined,
    close: () => Promise.resolve(),
  };
  fake.restart = () => {
    fake.state = initialState(opts.segments, opts.gradient, palettes, opts.leds);
    fake.painted.clear();
    unpainted.clear();
    fake.uptime = 0;
  };
  // Custom palettes load from palette0.json upwards and stop at the first missing file (as on WLED 0.14+).
  const customPalettes = () => {
    let n = 0;
    while (n < 10 && fake.files.has(`palette${n}.json`)) n++;
    return n;
  };
  const customId = (n: number) => (style === 'wled16' ? 200 + n : 255 - n);
  const validPal = (pal: number) => {
    if (style === 'legacy' || pal < palettes.length) return true;
    for (let n = 0; n < customPalettes(); n++) if (customId(n) === pal) return true;
    return false;
  };
  /** /json/palx page: built-ins as two-stop gradients, then custom palettes (ids per style) with their file stops. */
  const palx = (page: number) => {
    const entries: [number, unknown][] = palettes.map((_, i) => [i, [[0, (i * 25) % 256, 0, 0], [255, 0, 0, (i * 25) % 256]]]);
    for (let n = 0; n < customPalettes(); n++) {
      let stops: number[][] = [];
      try {
        const p = (JSON.parse(fake.files.get(`palette${n}.json`) ?? '{}') as { palette?: number[] }).palette ?? [];
        for (let i = 0; i + 3 < p.length; i += 4) stops.push(p.slice(i, i + 4));
      } catch {
        stops = [];
      }
      entries.push([customId(n), stops]);
    }
    const m = Math.max(0, Math.ceil(entries.length / 8) - 1);
    const at = Math.min(Math.max(0, page), m) * 8;
    return { m, p: Object.fromEntries(entries.slice(at, at + 8).map(([id, v]) => [String(id), v])) };
  };

  const paletteFileStops = (n: number): number[][] => {
    const out: number[][] = [];
    try {
      const p = (JSON.parse(fake.files.get(`palette${n}.json`) ?? '{}') as { palette?: number[] }).palette ?? [];
      for (let i = 0; i + 3 < p.length; i += 4) out.push(p.slice(i, i + 4));
    } catch {
      /* not a palette file */
    }
    return out;
  };
  fake.render = (segId) => {
    const seg = fake.state.seg.find((s) => s.id === segId);
    if (!seg) return undefined;
    const count = seg.stop - seg.start;
    if (seg.frz) return (fake.painted.get(segId) ?? []).map((c) => [...c]);
    if (seg.fx === 0) return Array.from({ length: count }, () => [...(seg.col[0] ?? [0, 0, 0])]);
    if (seg.fx !== WLED_EFFECTS.indexOf('Palette')) return undefined;
    if (seg.pal === palettes.indexOf('* Color Gradient')) return spreadStops(seg.col.slice(0, 3).map((c, i) => [i * 127.5, ...c]), count);
    for (let n = 0; n < customPalettes(); n++) if (customId(n) === seg.pal) return spreadStops(paletteFileStops(n), count);
    return undefined;
  };

  const info = () => ({
    ver,
    vid: 2412100,
    uptime: fake.uptime,
    leds: { count: (opts.leds ?? 60) * fake.state.seg.length, rgbw: opts.rgbw ?? false, cct: opts.cct ?? false, pwr: 0, fps: 42, maxpwr: 850, maxseg: 32 },
    name: 'TV Strip',
    udpport: 21324,
    live: false,
    fxcount: WLED_EFFECTS.length,
    palcount: palettes.length,
    ...(versionAtLeast(ver, 0, 14) ? { cpalcount: customPalettes() } : {}),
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
          applyPatch(fake.state, body, validPal, fake.painted, { unpainted, report: (seg, reason) => fake.blackFrames.push({ post, seg, reason }) });
          fake.onChange?.(fake.state);
          send(200, body.v ? fake.state : { success: true });
        })
        .catch(() => send(400, { error: 9 }));
      return;
    }
    if (url.pathname === '/upload' && req.method === 'POST') {
      readBuffer(req)
        .then((raw) => {
          const files = parseMultipart(raw, String(req.headers['content-type'] ?? ''));
          if (!files.length) return send(400, { error: 'no file' });
          for (const f of files) {
            fake.uploads.push(f);
            fake.files.set(f.name, f.content);
          }
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('File Uploaded!');
        })
        .catch(() => send(500, { error: 'upload failed' }));
      return;
    }
    const file = req.method === 'GET' ? fake.files.get(url.pathname.slice(1)) : undefined;
    if (file !== undefined) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(file);
      return;
    }
    if (url.pathname === '/json/info') return send(200, info());
    if (url.pathname === '/json/eff') return send(200, WLED_EFFECTS);
    if (url.pathname === '/json/pal') return send(200, palettes);
    if (url.pathname === '/json/palx') return send(200, palx(parseInt(url.searchParams.get('page') ?? '0', 10) || 0));
    if (url.pathname === '/json/fxdata') return send(200, WLED_EFFECTS.map((e) => (e === 'Palette' ? WLED_PALETTE_FXDATA : '')));
    if (url.pathname === '/json' && req.method === 'GET') return send(200, { state: fake.state, info: info(), effects: WLED_EFFECTS, palettes });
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
