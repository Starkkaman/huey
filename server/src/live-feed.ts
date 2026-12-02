// Live LED feed (docs/PROTOCOL.md → Live LED feed): `GET /api/live?entity_id=<light>` websocket that relays a WLED
// strip's real LEDs to dashboard cards. One upstream per WLED host, shared by every listener of that host and open
// only while someone listens (closed closeDelayMs after the last one leaves):
// - WLED's own websocket ws://<host>/ws with {"lv":true}: binary live-view frames ('L', version 1 = 1D / 2 = 2D with
//   width and height, then RGB triples; long strips come downsampled) and the state + info JSON WLED pushes on
//   connect and after every change.
// - Fallback while the socket or its live view is missing: GET /json/live ({"leds":["RRGGBB",…],"n":step}) at
//   1000 / pollMs Hz, plus /json/state (statePollMs) and /json/info while the socket is closed. The socket (or the
//   live view) is tried again every wsRetryMs.
// Each listener gets its light's segment (start..stop) in strip order, as WLED shows it (brightness already
// applied by WLED; Huey does not scale again), at most maxFps frames per second, only when it changed, plus a
// keep-alive every keepAliveMs; {"t":"off"} while the strip or the segment is off. Frames for a slow client are
// dropped (bufferedAmount above maxBuffered), never queued.
import WebSocket from 'ws';
import { systemClock, type Clock } from './limiter.js';
import { log } from './log.js';

/** What a light id stands for: unknown, a light that is not a WLED strip, or a WLED host (+ segment; none = main light). */
export type FeedTarget = { kind: 'unknown' } | { kind: 'not_wled' } | { kind: 'wled'; host: string; seg?: number };

export interface LiveFeedOptions {
  clock?: Clock;
  /** Most frames per second per client (10). */
  maxFps?: number;
  /** A frame (or `off`) at least this often, also when nothing changed (5000). */
  keepAliveMs?: number;
  /** Upstream closes this long after its last listener left (5000). */
  closeDelayMs?: number;
  /** /json/live poll interval in the fallback (200 = 5 Hz). */
  pollMs?: number;
  /** /json/state poll interval while WLED's websocket is closed (1000). */
  statePollMs?: number;
  /** No live-view frame this long after {"lv":true} (or the last frame) → poll /json/live (2000). */
  liveTimeoutMs?: number;
  /** In the fallback: try WLED's websocket / live view again this often (30000). */
  wsRetryMs?: number;
  /** Unreachable host: try again this often (3000). */
  retryMs?: number;
  /** Per request / websocket handshake timeout (3000). */
  timeoutMs?: number;
  /** A client with more than this many bytes unsent gets no new frame (16384). */
  maxBuffered?: number;
  /** Model not loaded yet (Huey just started): wait this long for the light before unknown_entity (10000). */
  pendingMs?: number;
  fetch?: typeof fetch;
}

export interface LiveFeedDeps {
  /** 'pending' while the HA model is not loaded yet. */
  resolve(entityId: string): FeedTarget | 'pending';
}

interface SegState {
  id: number;
  start: number;
  stop: number;
  startY?: number;
  stopY?: number;
  on: boolean;
}

interface StripState {
  on: boolean;
  seg: SegState[];
}

interface StripInfo {
  count?: number;
  matrix?: { w: number; h: number };
}

/** Live-view samples: RGB triples of every `step`-th LED (1D) or a w×h downsampled matrix (2D). */
export interface LiveFrame {
  rgb: Uint8Array;
  version: 1 | 2;
  /** 2D: matrix size of the frame. */
  w?: number;
  h?: number;
  /** 1D: LEDs per sample when known (/json/live "n"); else total / samples, rounded up. */
  step?: number;
}

type Required2<T> = { [K in keyof T]-?: T[K] };

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).toUpperCase().padStart(2, '0'));

/** Parse a WLED live-view websocket frame; undefined when it is not one. */
export function parseLiveFrame(buf: Uint8Array): LiveFrame | undefined {
  if (buf.length < 2 || buf[0] !== 0x4c) return undefined;
  if (buf[1] === 2) {
    if (buf.length < 4) return undefined;
    return { rgb: buf.subarray(4, 4 + Math.floor((buf.length - 4) / 3) * 3), version: 2, w: buf[2]!, h: buf[3]! };
  }
  return { rgb: buf.subarray(2, 2 + Math.floor((buf.length - 2) / 3) * 3), version: 1 };
}

/** Parse a /json/live body. */
export function parseJsonLive(body: unknown): LiveFrame | undefined {
  const b = body as { leds?: unknown; n?: unknown } | null;
  if (!b || !Array.isArray(b.leds)) return undefined;
  const rgb = new Uint8Array(b.leds.length * 3);
  b.leds.forEach((hex, i) => {
    const v = typeof hex === 'string' ? parseInt(hex.slice(-6), 16) : NaN;
    if (!Number.isFinite(v)) return;
    rgb[i * 3] = (v >> 16) & 255;
    rgb[i * 3 + 1] = (v >> 8) & 255;
    rgb[i * 3 + 2] = v & 255;
  });
  return { rgb, version: 1, ...(typeof b.n === 'number' && b.n >= 1 ? { step: Math.floor(b.n) } : {}) };
}

/** Linear LED indices (strip order) of a range: 1D start..stop, or a 2D rectangle row by row. */
function ledIndices(range: { start: number; stop: number; startY?: number; stopY?: number }, info: StripInfo): number[] {
  const out: number[] = [];
  const w = info.matrix?.w;
  if (w && range.startY !== undefined && range.stopY !== undefined) {
    for (let y = range.startY; y < range.stopY; y++) for (let x = range.start; x < range.stop; x++) out.push(y * w + x);
    return out;
  }
  for (let i = range.start; i < range.stop; i++) out.push(i);
  return out;
}

/** The range's LEDs as uppercase hex (6 chars per LED), mapped from a (possibly downsampled) frame. */
export function sliceHex(frame: LiveFrame, range: { start: number; stop: number; startY?: number; stopY?: number }, info: StripInfo): string {
  const samples = Math.floor(frame.rgb.length / 3);
  if (samples === 0) return '';
  const idx = ledIndices(range, info);
  let sampleOf: (i: number) => number;
  if (frame.version === 2 && frame.w && frame.h) {
    const fw = frame.w;
    const fh = frame.h;
    const W = info.matrix?.w ?? fw;
    const H = info.matrix?.h ?? fh;
    sampleOf = (i) => {
      const x = i % W;
      const y = Math.floor(i / W);
      return Math.min(fh - 1, Math.floor((y * fh) / H)) * fw + Math.min(fw - 1, Math.floor((x * fw) / W));
    };
  } else {
    const total = info.count && info.count > 0 ? info.count : samples;
    const step = frame.step ?? Math.max(1, Math.ceil(total / samples));
    sampleOf = (i) => Math.floor(i / step);
  }
  let out = '';
  for (const i of idx) {
    const s = Math.min(samples - 1, Math.max(0, sampleOf(i))) * 3;
    out += HEX[frame.rgb[s]!]! + HEX[frame.rgb[s + 1]!]! + HEX[frame.rgb[s + 2]!]!;
  }
  return out;
}

function parseState(raw: unknown): StripState | undefined {
  const s = raw as { on?: unknown; seg?: unknown } | null;
  if (!s || typeof s !== 'object' || !Array.isArray(s.seg)) return undefined;
  const seg = (s.seg as Record<string, unknown>[]).flatMap((x, i) => {
    if (!x || typeof x.start !== 'number' || typeof x.stop !== 'number') return [];
    const out: SegState = { id: typeof x.id === 'number' ? x.id : i, start: x.start, stop: x.stop, on: x.on !== false };
    if (typeof x.startY === 'number' && typeof x.stopY === 'number') Object.assign(out, { startY: x.startY, stopY: x.stopY });
    return [out];
  });
  return { on: s.on !== false, seg };
}

function parseInfo(raw: unknown): StripInfo | undefined {
  const leds = (raw as { leds?: { count?: unknown; matrix?: { w?: unknown; h?: unknown } } } | null)?.leds;
  if (!leds) return undefined;
  const out: StripInfo = {};
  if (typeof leds.count === 'number') out.count = leds.count;
  if (typeof leds.matrix?.w === 'number' && typeof leds.matrix.h === 'number') out.matrix = { w: leds.matrix.w, h: leds.matrix.h };
  return out;
}

class Unreachable extends Error {}

/** One WLED host: WLED's websocket and/or the /json polling, shared by all listeners of the host. */
class Upstream {
  readonly listeners = new Set<Listener>();
  state?: StripState;
  info?: StripInfo;
  frame?: LiveFrame;
  down = false;
  private ws?: WebSocket;
  private wsOpen = false;
  private wsAttemptAt = -Infinity;
  private lvAt = -Infinity;
  private lastLiveAt = -Infinity;
  private lastStateAt = -Infinity;
  private lastFailAt = -Infinity;
  private tickTimer?: unknown;
  private busy = false;
  closeTimer?: unknown;
  private stopped = false;

  constructor(
    readonly host: string,
    private o: Required2<Omit<LiveFeedOptions, 'clock' | 'fetch'>>,
    private clock: Clock,
    private fetchFn: typeof fetch,
  ) {}

  start(): void {
    this.openWs();
    this.schedule(this.o.pollMs);
  }

  stop(): void {
    this.stopped = true;
    if (this.tickTimer !== undefined) this.clock.clearTimeout(this.tickTimer);
    if (this.closeTimer !== undefined) this.clock.clearTimeout(this.closeTimer);
    this.closeWs();
  }

  private notify(): void {
    for (const l of this.listeners) l.update();
  }

  private openWs(): void {
    if (this.stopped || this.ws) return;
    this.wsAttemptAt = this.clock.now();
    const ws = new WebSocket(`ws://${this.host}/ws`, { handshakeTimeout: this.o.timeoutMs });
    this.ws = ws;
    ws.on('open', () => {
      this.wsOpen = true;
      this.sendLv();
    });
    ws.on('message', (raw, binary) => {
      if (binary) {
        const frame = Buffer.isBuffer(raw) ? parseLiveFrame(raw) : undefined;
        if (!frame) return;
        this.lastLiveAt = this.clock.now();
        this.frame = frame;
        this.up();
        this.notify();
        return;
      }
      let msg: { state?: unknown; info?: unknown };
      try {
        msg = JSON.parse(String(raw)) as typeof msg;
      } catch {
        return;
      }
      const state = parseState(msg.state);
      const info = parseInfo(msg.info);
      if (info) this.info = info;
      if (state) {
        this.state = state;
        this.lastStateAt = this.clock.now();
        this.up();
        this.notify();
      }
    });
    ws.on('error', (err: Error) => log.debug(`live: ${this.host} websocket: ${err.message}`));
    ws.on('close', () => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.wsOpen = false;
      // Poll at once instead of waiting for the next tick.
      if (!this.stopped) this.schedule(0);
    });
  }

  private closeWs(): void {
    const ws = this.ws;
    this.ws = undefined;
    this.wsOpen = false;
    if (!ws) return;
    ws.removeAllListeners('message');
    ws.on('error', () => undefined);
    if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
    else ws.close();
  }

  private sendLv(): void {
    this.lvAt = this.clock.now();
    try {
      this.ws?.send(JSON.stringify({ lv: true }));
    } catch {
      /* closing */
    }
  }

  /** True while WLED's live view is delivering (or has just been asked for). */
  private liveActive(now: number): boolean {
    if (!this.ws) return false;
    return now - Math.max(this.lastLiveAt, this.lvAt, this.wsAttemptAt) < this.o.liveTimeoutMs;
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    if (this.tickTimer !== undefined) this.clock.clearTimeout(this.tickTimer);
    this.tickTimer = this.clock.setTimeout(() => {
      this.tickTimer = undefined;
      void this.tick().finally(() => this.schedule(this.o.pollMs));
    }, ms);
  }

  private async tick(): Promise<void> {
    if (this.stopped || this.busy) return;
    const now = this.clock.now();
    if (this.down && now - this.lastFailAt < this.o.retryMs) return;
    if (this.liveActive(now)) return;
    this.busy = true;
    try {
      if (!this.ws) {
        // Socket closed: state over HTTP; try the socket again now and then (at once after an outage).
        if (!this.info) this.info = parseInfo(await this.getJson('/json/info')) ?? {};
        if (now - this.lastStateAt >= this.o.statePollMs || !this.state) {
          const state = parseState(await this.getJson('/json/state'));
          if (state) {
            this.state = state;
            this.lastStateAt = this.clock.now();
          }
        }
        if (this.down || now - this.wsAttemptAt >= this.o.wsRetryMs) this.openWs();
      } else if (this.wsOpen && now - this.lvAt >= this.o.wsRetryMs) {
        this.sendLv();
      }
      const frame = parseJsonLive(await this.getJson('/json/live'));
      if (frame) this.frame = frame;
      this.up();
      this.notify();
    } catch (err) {
      if (err instanceof Unreachable) this.markDown(err);
      else log.debug(`live: ${this.host}: ${(err as Error).message}`);
    } finally {
      this.busy = false;
    }
  }

  private up(): void {
    if (!this.down) return;
    this.down = false;
    log.info(`live: ${this.host} is reachable again`);
  }

  private markDown(err: Error): void {
    this.lastFailAt = this.clock.now();
    if (this.down) return;
    this.down = true;
    this.frame = undefined;
    log.warn(`live: ${this.host} not reachable: ${err.message}`);
    for (const l of this.listeners) l.unreachable();
  }

  private async getJson(path: string): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchFn(`http://${this.host}${path}`, { signal: AbortSignal.timeout(this.o.timeoutMs) });
    } catch (err) {
      throw new Unreachable((err as Error).message);
    }
    if (!res.ok) {
      await res.arrayBuffer().catch(() => undefined);
      throw new Error(`${path}: HTTP ${res.status}`);
    }
    return res.json();
  }
}

/** One client of /api/live. */
class Listener {
  private helloSent = false;
  private last?: string;
  private lastSentAt = -Infinity;
  private rateTimer?: unknown;
  private keepTimer?: unknown;
  private downSent = false;
  closed = false;

  constructor(
    private ws: WebSocket,
    private entityId: string,
    private seg: number | undefined,
    private up: Upstream,
    private o: Required2<Omit<LiveFeedOptions, 'clock' | 'fetch'>>,
    private clock: Clock,
  ) {}

  /** The light's LED range and whether it shows: its segment; the main light = the only segment, or the whole strip. */
  private range(): { start: number; stop: number; startY?: number; stopY?: number; on: boolean } | undefined {
    const st = this.up.state;
    if (!st) return undefined;
    const seg = this.seg !== undefined ? st.seg.find((s) => s.id === this.seg) : st.seg.length === 1 ? st.seg[0] : undefined;
    if (seg) return { ...seg, on: st.on && seg.on };
    if (this.seg !== undefined) return { start: 0, stop: 0, on: false };
    const total = this.up.info?.count ?? st.seg.reduce((m, s) => Math.max(m, s.stop), 0);
    return { start: 0, stop: total, on: st.on };
  }

  private send(msg: Record<string, unknown>): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  unreachable(): void {
    if (this.downSent || this.closed) return;
    this.downSent = true;
    this.send({ t: 'error', code: 'unreachable', msg: 'WLED is not reachable; retrying' });
  }

  /** Upstream changed (or a timer fired): send hello / a frame / off when due. */
  update(): void {
    if (this.closed || this.up.down) return;
    const r = this.range();
    if (!r) return;
    if (!this.helloSent) {
      this.helloSent = true;
      this.send({ t: 'hello', entity_id: this.entityId, n: ledIndices(r, this.up.info ?? {}).length });
    }
    if (this.downSent) {
      // Back after an outage: the next frame goes out at once.
      this.downSent = false;
      this.last = undefined;
    }
    const now = this.clock.now();
    const wait = this.lastSentAt + 1000 / this.o.maxFps - now;
    if (wait > 0) {
      this.rateTimer ??= this.clock.setTimeout(() => {
        this.rateTimer = undefined;
        this.update();
      }, wait);
      return;
    }
    let msg: string | undefined;
    if (!r.on) msg = 'off';
    else if (this.up.frame) msg = sliceHex(this.up.frame, r, this.up.info ?? {});
    if (msg === undefined) return;
    if (msg === this.last && now - this.lastSentAt < this.o.keepAliveMs) {
      // Unchanged: the keep-alive timer sends it again when due (re-armed in case a timer fired early).
      if (this.keepTimer === undefined) this.arm(Math.max(1, this.o.keepAliveMs - (now - this.lastSentAt)));
      return;
    }
    if (this.ws.bufferedAmount > this.o.maxBuffered) {
      // Slow client: drop this frame; try again on the next change or shortly.
      this.arm(1000 / this.o.maxFps);
      return;
    }
    this.send(msg === 'off' ? { t: 'off' } : { t: 'frame', leds: msg });
    this.last = msg;
    this.lastSentAt = now;
    this.arm(this.o.keepAliveMs);
  }

  private arm(ms: number): void {
    if (this.keepTimer !== undefined) this.clock.clearTimeout(this.keepTimer);
    this.keepTimer = this.clock.setTimeout(() => {
      this.keepTimer = undefined;
      this.update();
    }, ms);
  }

  close(): void {
    this.closed = true;
    if (this.rateTimer !== undefined) this.clock.clearTimeout(this.rateTimer);
    if (this.keepTimer !== undefined) this.clock.clearTimeout(this.keepTimer);
  }
}

export class LiveFeed {
  private upstreams = new Map<string, Upstream>();
  private clock: Clock;
  private fetchFn: typeof fetch;
  private o: Required2<Omit<LiveFeedOptions, 'clock' | 'fetch'>>;
  private pending = new Set<unknown>();
  private sockets = new Set<WebSocket>();

  constructor(
    private deps: LiveFeedDeps,
    opts: LiveFeedOptions = {},
  ) {
    this.clock = opts.clock ?? systemClock;
    this.fetchFn = opts.fetch ?? ((...a) => fetch(...a));
    this.o = {
      maxFps: opts.maxFps ?? 10,
      keepAliveMs: opts.keepAliveMs ?? 5000,
      closeDelayMs: opts.closeDelayMs ?? 5000,
      pollMs: opts.pollMs ?? 200,
      statePollMs: opts.statePollMs ?? 1000,
      liveTimeoutMs: opts.liveTimeoutMs ?? 2000,
      wsRetryMs: opts.wsRetryMs ?? 30000,
      retryMs: opts.retryMs ?? 3000,
      timeoutMs: opts.timeoutMs ?? 3000,
      maxBuffered: opts.maxBuffered ?? 16384,
      pendingMs: opts.pendingMs ?? 10000,
    };
  }

  /** Hosts with an upstream now (open, or closing within closeDelayMs). */
  hosts(): string[] {
    return [...this.upstreams.keys()];
  }

  /** Serve one /api/live client for `entityId`. */
  attach(ws: WebSocket, entityId: string): void {
    this.sockets.add(ws);
    ws.once('close', () => this.sockets.delete(ws));
    const started = this.clock.now();
    const go = () => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const t = entityId ? this.deps.resolve(entityId) : { kind: 'unknown' as const };
      if (t === 'pending') {
        if (this.clock.now() - started < this.o.pendingMs) {
          const timer = this.clock.setTimeout(() => {
            this.pending.delete(timer);
            go();
          }, 250);
          this.pending.add(timer);
          return;
        }
        return this.fail(ws, 'unknown_entity', `${entityId}: Huey has not loaded the lights from Home Assistant yet`);
      }
      if (t.kind === 'unknown') return this.fail(ws, 'unknown_entity', `${entityId || '(none)'} is not a light Huey knows`);
      if (t.kind === 'not_wled') return this.fail(ws, 'not_wled', `${entityId} is not a WLED strip`);
      this.listen(ws, entityId, t.host, t.seg);
    };
    go();
  }

  private fail(ws: WebSocket, code: 'not_wled' | 'unknown_entity', msg: string): void {
    ws.send(JSON.stringify({ t: 'error', code, msg }));
    ws.close(1000);
  }

  private listen(ws: WebSocket, entityId: string, host: string, seg: number | undefined): void {
    let up = this.upstreams.get(host);
    if (!up) {
      up = new Upstream(host, this.o, this.clock, this.fetchFn);
      this.upstreams.set(host, up);
      up.start();
    }
    if (up.closeTimer !== undefined) {
      this.clock.clearTimeout(up.closeTimer);
      up.closeTimer = undefined;
    }
    const l = new Listener(ws, entityId, seg, up, this.o, this.clock);
    up.listeners.add(l);
    if (up.down) l.unreachable();
    else l.update();
    const upstream = up;
    ws.once('close', () => {
      l.close();
      upstream.listeners.delete(l);
      if (upstream.listeners.size > 0) return;
      upstream.closeTimer = this.clock.setTimeout(() => {
        upstream.closeTimer = undefined;
        if (upstream.listeners.size > 0) return;
        upstream.stop();
        if (this.upstreams.get(host) === upstream) this.upstreams.delete(host);
      }, this.o.closeDelayMs);
    });
  }

  close(): void {
    for (const t of this.pending) this.clock.clearTimeout(t);
    this.pending.clear();
    for (const up of this.upstreams.values()) {
      for (const l of up.listeners) l.close();
      up.stop();
    }
    this.upstreams.clear();
    for (const ws of this.sockets) ws.terminate();
    this.sockets.clear();
  }
}
