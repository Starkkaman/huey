// WLED driver (docs/SPEC.md → Drivers → wled): lights of the `wled` integration.
// - Colour, white, brightness and power go through HA's light.turn_on / turn_off (keeps HA in sync).
// - Strip gradients and native effects go to the device's JSON API (http://<host>/json/state):
//   1 stop = solid colour; 2–3 stops = segment colours + the "* Color Gradient" palette (looked up by name);
//   4–5 stops = custom palette file palette0.json (WLED ≥ 0.14) uploaded to /upload once the stops have settled
//   (settleMs without a newer write) and at most once per uploadMs. In between, live previews paint the segment's
//   LEDs directly ("i", per-LED API, WLED ≥ 0.10; the segment freezes) with the same interpolation as the palette;
//   the final select unfreezes it (frz: false). No flash to black: previews never send fx (a segment not on the
//   Palette effect gets it in a post before the first "i"), every preview and the select carry tt: 0, and the
//   select sends fx only when it changes. Without "i" the preview is the first 3 stops in Color Gradient.
//   Older firmware falls back to 3 stops with a toast. All state writes to a host go through one queue, so a
//   preview never lands after the select that follows it.
//   The custom palette's id comes from /json/palx (WLED 16 lists it from 200 up; 0.14/0.15 use 255 - N, also the
//   fallback when palx lists none); found after loading a host and after each upload, cached per host.
// - The "Palette" effect is sent still and spread once over the strip: sx 0, c1 (rotation) 0, o1–o3 off and ix
//   (size) from the effect's /json/fxdata defaults (112 when unknown); older firmware ignores c1/o1–o3.
// - Segments: a segment light (unique_id "<mac>_<seg>") is a strip on its segment; the main light
//   (unique_id "<mac>") is the strip only while the device has a single segment, else a brightness master.
// - Stops are read back from /json/state (every pollMs while a browser is connected and right after our own
//   writes) and published through hooks (app.ts → store → live patches).
// - An unreachable host is toasted once; its lights lose caps.maxStops (the UI shows a bulb) until it answers.
import { systemClock, type Clock } from '../limiter.js';
import { log } from '../log.js';
import type { Light } from '../model.js';
import type { Hs, LightCaps } from '../protocol.js';
import { haCaps, haServiceCall } from './ha-light.js';
import type { Driver, DriverCommand, DriverContext } from './types.js';

export type Rgb = [number, number, number];

export const GRADIENT_PALETTE = '* Color Gradient';
/** Effect that renders the segment palette across the strip ("Solid" ignores the palette). Speed 0 = still. */
export const GRADIENT_EFFECT = 'Palette';
/** WLED 0.14/0.15 give custom palette N (paletteN.json) the id 255 - N; WLED 16 lists them in /json/palx from 200. */
export const CUSTOM_PALETTE_FILE = 'palette0.json';
export const CUSTOM_PALETTE_ID = 255;
/** Size (ix) of the Palette effect when /json/fxdata has no default: one full spread over a 1D strip. */
export const GRADIENT_SIZE = 112;
/** Palettes per /json/palx page. */
const PALX_PAGE = 8;
/** At most this many LEDs per per-LED ("i") post; longer segments are painted in several posts. */
export const LEDS_PER_POST = 256;
export const FALLBACK_TOAST = 'This strip supports up to 3 colours';

export interface WledHooks {
  toast(text: string, kind?: 'info' | 'error'): void;
  /** Stops currently stored for a light. */
  stopsOf(lightId: string): Hs[] | undefined;
  /** Stops read back from the strip that differ from the stored ones. */
  publishStops(lightId: string, stops: Hs[]): void;
  /** Capabilities changed (lists loaded, host down or back, segments changed): rebuild the wire lights. */
  refresh(): void;
}

export interface WledOptions {
  clock?: Clock;
  /** Read-back interval while a browser is connected (5000). */
  pollMs?: number;
  /** Minimum ms between two custom palette uploads to one host (1500). */
  uploadMs?: number;
  /** Quiet time after the last 4–5 stop write before its palette is uploaded, on per-LED preview firmware (400). */
  settleMs?: number;
  /** Delay of the read-back after our own writes (300). */
  readBackMs?: number;
  /** Minimum ms between probes of an unreachable host (10000). */
  retryMs?: number;
  /** Per-request timeout (3000). */
  timeoutMs?: number;
}

/** Engine-facing native effect: effect and palette by name or id; speed/intensity 0..255. */
export interface NativeEffect {
  fx: string | number;
  sx?: number;
  ix?: number;
  pal?: string | number;
}

interface WledSeg {
  id?: number;
  start?: number;
  stop?: number;
  len?: number;
  col?: number[][];
  fx?: number;
  pal?: number;
  frz?: boolean;
}

interface WledInfo {
  ver?: string;
  cpalcount?: number;
  palcount?: number;
  leds?: { count?: number; cct?: boolean | number; rgbw?: boolean; lc?: number; seglc?: number[] };
}

interface PendingUpload {
  seg: number;
  stops: Hs[];
  /** Time of the write; with `settle` the upload waits until settleMs after it (per-LED previews). */
  at: number;
  settle: boolean;
}

interface Host {
  host: string;
  status: 'unknown' | 'up' | 'down';
  loading?: Promise<void>;
  lastProbe: number;
  info: WledInfo;
  effects: string[];
  palettes: string[];
  segIds: number[];
  customPalettes: boolean;
  /** Per-LED "i" writes (WLED ≥ 0.10): live previews of 4–5 stops. */
  perLed: boolean;
  /** LEDs per segment id (stop - start from /json/state). */
  segLens: Map<number, number>;
  /** Effect (fx) per segment id: from /json/state, then from our own writes. */
  segFx: Map<number, number>;
  /** Segments we painted with "i" (frozen) and the stops painted, until a write unfreezes them. */
  painted: Map<number, Hs[]>;
  /** Tail of the state write queue (previews, selects, uploads run one after another, in order). */
  queue: Promise<void>;
  /** /json/fxdata entries (effect parameters and defaults), [] when the firmware has none. */
  fxData: string[];
  /** Id of palette0.json (from /json/palx, else 255); undefined until looked up. */
  customId?: number;
  /** Lights of this host seen by caps(). */
  lights: Set<string>;
  /** Stops in palette0.json: ours (uploaded or read), null when unreadable, undefined when not read yet. */
  palette?: Hs[] | null;
  lastUpload: number;
  /** Time of our last write (state post or upload). */
  lastWrite: number;
  uploadTimer?: unknown;
  pending?: PendingUpload;
  uploading?: Promise<void>;
  readTimer?: unknown;
}

class Unreachable extends Error {}

// ---- colour helpers (wire hs: hue 0..360, saturation 0..1; value is always full) ----

export function hsToRgb([h, s]: Hs): Rgb {
  const f = (n: number) => {
    const k = (n + h / 60) % 6;
    return Math.round(255 * (1 - s * Math.max(0, Math.min(k, 4 - k, 1))));
  };
  return [f(5), f(3), f(1)];
}

export function rgbToHs([r, g, b]: Rgb): Hs {
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  if (max <= 0 || d === 0) return [0, 0];
  let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h *= 60;
  if (h < 0) h += 360;
  return [Math.round(h * 10) / 10, Math.round((d / max) * 1000) / 1000];
}

const mix = (a: Rgb, b: Rgb): Rgb => [Math.round((a[0] + b[0]) / 2), Math.round((a[1] + b[1]) / 2), Math.round((a[2] + b[2]) / 2)];
const near = (a: Rgb, b: Rgb, tol = 3) => a.every((x, i) => Math.abs(x - b[i]!) <= tol);
const toRgb = (c: number[] | undefined): Rgb => [c?.[0] ?? 0, c?.[1] ?? 0, c?.[2] ?? 0];

/** Same colours (compared as RGB, a few steps of rounding allowed). */
export function sameStops(a: Hs[], b: Hs[]): boolean {
  return a.length === b.length && a.every((s, i) => near(hsToRgb(s), hsToRgb(b[i]!)));
}

/** Segment colours for a 2–3 stop "* Color Gradient": 2 stops get their midpoint as the middle colour. */
export function gradientColours(stops: Hs[]): Rgb[] {
  const rgb = stops.slice(0, 3).map(hsToRgb);
  return rgb.length === 2 ? [rgb[0]!, mix(rgb[0]!, rgb[1]!), rgb[1]!] : rgb;
}

/** WLED custom palette file: stops evenly spaced over 0..255. */
export function paletteFile(stops: Hs[]): { palette: number[] } {
  const n = stops.length;
  return { palette: stops.flatMap((s, i) => [n > 1 ? Math.round((i * 255) / (n - 1)) : 0, ...hsToRgb(s)]) };
}

/** Stops of a custom palette file ({"palette":[pos,r,g,b,...]}); undefined when it isn't one. */
export function paletteStops(file: unknown): Hs[] | undefined {
  const p = (file as { palette?: unknown } | null)?.palette;
  if (!Array.isArray(p) || p.length < 8 || p.length % 4 !== 0 || !p.every((x) => typeof x === 'number')) return undefined;
  const out: Hs[] = [];
  for (let i = 0; i < p.length; i += 4) out.push(rgbToHs([p[i + 1], p[i + 2], p[i + 3]] as Rgb));
  return out.length <= 5 ? out : undefined;
}

/** Segment id from a unique_id "<mac>_<seg>"; undefined for the main light ("<mac>") or no unique_id. */
export function segmentOf(light: Pick<Light, 'uniqueId'>): number | undefined {
  const m = /_(\d+)$/.exec(light.uniqueId ?? '');
  return m ? Number(m[1]) : undefined;
}

export function versionAtLeast(ver: string | undefined, major: number, minor: number): boolean {
  const [a = 0, b = 0] = (ver ?? '').split('.').map((x) => parseInt(x, 10) || 0);
  return a > major || (a === major && b >= minor);
}

/** White channel or CCT: leds.seglc / leds.lc bits 0x02 (W) and 0x04 (CCT), else leds.rgbw / leds.cct. */
function whiteOf(info: WledInfo, segIndex: number): boolean {
  const leds = info.leds ?? {};
  const segLc = Array.isArray(leds.seglc) ? leds.seglc[segIndex] : undefined;
  const lc = typeof segLc === 'number' ? segLc : leds.lc;
  if (typeof lc === 'number') return (lc & 0x06) !== 0;
  return Boolean(leds.cct) || Boolean(leds.rgbw);
}

/** host[:port] of a light's WLED device. */
const hostOf = (l: Pick<Light, 'wledHost'>) => l.wledHost;

/** Effect names worth listing (WLED pads its list with reserved slots). */
const listedEffect = (name: string) => name !== 'RSVD' && name !== '-' && name !== '';

export class WledDriver implements Driver {
  readonly id = 'wled';
  readonly minIntervalMs = 100;
  private hosts = new Map<string, Host>();
  private hooks?: WledHooks;
  private ctx?: DriverContext;
  private clock: Clock;
  private clients = 0;
  private pollTimer?: unknown;
  private closed = false;
  private fallbackToasted = new Set<string>();
  private o: Required<Omit<WledOptions, 'clock'>>;

  constructor(opts: WledOptions = {}) {
    this.clock = opts.clock ?? systemClock;
    this.o = {
      pollMs: opts.pollMs ?? 5000,
      uploadMs: opts.uploadMs ?? 1500,
      settleMs: opts.settleMs ?? 400,
      readBackMs: opts.readBackMs ?? 300,
      retryMs: opts.retryMs ?? 10000,
      timeoutMs: opts.timeoutMs ?? 3000,
    };
  }

  /** Wire the driver to the app (toasts, stored stops, live refresh). */
  bind(hooks: WledHooks, ctx?: DriverContext): void {
    this.hooks = hooks;
    if (ctx) this.ctx = ctx;
  }

  /** Number of connected browsers; read-back polling runs while it is above 0. */
  setClients(n: number): void {
    const before = this.clients;
    this.clients = Math.max(0, n);
    if (this.clients === 0 && this.pollTimer !== undefined) {
      this.clock.clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    } else if (this.clients > 0 && before === 0 && this.pollTimer === undefined) {
      void this.poll();
      this.schedulePoll();
    }
  }

  /** Reload effect/palette lists and info of every known host (e.g. after a reconnect). Caps stay until then. */
  reset(): void {
    for (const h of this.hosts.values()) if (!h.loading) h.loading = this.load(h);
  }

  close(): void {
    this.closed = true;
    if (this.pollTimer !== undefined) this.clock.clearTimeout(this.pollTimer);
    for (const h of this.hosts.values()) {
      if (h.uploadTimer !== undefined) this.clock.clearTimeout(h.uploadTimer);
      if (h.readTimer !== undefined) this.clock.clearTimeout(h.readTimer);
    }
  }

  match(light: Light, ctx: DriverContext): boolean {
    this.ctx ??= ctx;
    const ok = light.platform === 'wled' && Boolean(hostOf(light)) && !light.members;
    if (ok) this.host(hostOf(light)!).lights.add(light.id);
    return ok;
  }

  caps(light: Light, ctx: DriverContext): LightCaps {
    this.ctx ??= ctx;
    const h = this.host(hostOf(light)!);
    h.lights.add(light.id);
    this.ensure(h);
    const t = this.target(light);
    if (!t) return haCaps(light);
    return {
      colour: true,
      white: whiteOf(h.info, Math.max(0, h.segIds.indexOf(t.seg))),
      brightness: true,
      maxStops: h.customPalettes ? 5 : 3,
      effects: h.effects.filter(listedEffect),
      palettes: [...h.palettes],
    };
  }

  async apply(cmd: DriverCommand, ctx: DriverContext): Promise<void> {
    this.ctx ??= ctx;
    const light = ctx.light(cmd.lightId);
    const stops = cmd.on !== false && cmd.stops?.length ? cmd.stops : undefined;
    // Stops win over hs/kelvin (a plain colour would overwrite the gradient's first colour).
    const haCmd: DriverCommand = stops ? { ...cmd, hs: undefined, kelvin: undefined } : { ...cmd };
    delete haCmd.stops;
    const wantsHa = cmd.on !== undefined || haCmd.brightness !== undefined || haCmd.hs !== undefined || haCmd.kelvin !== undefined;
    if (wantsHa) await this.callHa(light, haCmd, ctx);
    if (stops) await this.setStops(light, cmd.lightId, stops);
  }

  /** Native WLED effect on a strip: POST /json/state {seg:[{id, fx, sx, ix, pal}]}. */
  async nativeEffect(lightId: string, effect: NativeEffect, ctx?: DriverContext): Promise<void> {
    if (ctx) this.ctx ??= ctx;
    const light = ctx ? ctx.light(lightId) : this.lightOf(lightId);
    if (!light?.wledHost) throw new Error(`${lightId} is not a WLED light`);
    const h = this.host(hostOf(light)!);
    await this.ready(h);
    if (h.status !== 'up') throw new Error('WLED is not reachable');
    const t = this.target(light);
    if (!t) throw new Error(`${light.name} is not a WLED strip`);
    const index = (v: string | number, list: string[], what: string) => {
      const i = typeof v === 'number' ? v : list.indexOf(v);
      if (!Number.isInteger(i) || i < 0) throw new Error(`unknown WLED ${what}: ${v}`);
      return i;
    };
    const byte = (x: number) => Math.round(Math.min(255, Math.max(0, x)));
    const seg: Record<string, number> = { id: t.seg, fx: index(effect.fx, h.effects, 'effect') };
    if (effect.sx !== undefined) seg.sx = byte(effect.sx);
    if (effect.ix !== undefined) seg.ix = byte(effect.ix);
    if (effect.pal !== undefined) seg.pal = index(effect.pal, h.palettes, 'palette');
    // A native effect replaces a gradient: drop a pending palette upload for this segment.
    if (h.pending?.seg === t.seg) this.dropPending(h);
    await this.guard(h, () => this.serial(h, async () => { await this.post(h, { seg: [this.unfreeze(h, t.seg, seg)] }); }));
  }

  /** Load a host's info and lists if needed; resolves when it is known to be up or down. */
  async ready(host: string | Host): Promise<boolean> {
    const h = typeof host === 'string' ? this.host(host) : host;
    if (h.status !== 'up' && !h.loading && (h.status === 'unknown' || this.clock.now() - h.lastProbe >= this.o.retryMs)) h.loading = this.load(h);
    if (h.loading) await h.loading;
    return h.status === 'up';
  }

  /** One read-back round: probe unreachable hosts (when due), read stops of reachable ones. */
  async poll(): Promise<void> {
    await Promise.all(
      [...this.hosts.values()].map(async (h) => {
        // Skip hosts we just wrote to: the read-back after that write covers them, and an older strip state
        // must not overwrite stops a browser is still dragging.
        if (h.status === 'up' && !h.loading) {
          if (this.clock.now() - h.lastWrite >= this.o.pollMs / 2) await this.readBack(h);
        }
        else await this.ready(h);
      }),
    );
  }

  // ---- internals ----

  private host(name: string): Host {
    let h = this.hosts.get(name);
    if (!h) {
      h = { host: name, status: 'unknown', lastProbe: -Infinity, info: {}, effects: [], palettes: [], segIds: [], customPalettes: false, perLed: false, segLens: new Map(), segFx: new Map(), painted: new Map(), queue: Promise.resolve(), fxData: [], lights: new Set(), lastUpload: -Infinity, lastWrite: -Infinity };
      this.hosts.set(name, h);
    }
    return h;
  }

  /** Start loading a host in the background when it is unknown, or down and due for a retry. */
  private ensure(h: Host): void {
    if (h.loading || h.status === 'up') return;
    if (h.status === 'down' && this.clock.now() - h.lastProbe < this.o.retryMs) return;
    h.loading = this.load(h);
  }

  private async load(h: Host): Promise<void> {
    h.lastProbe = this.clock.now();
    try {
      const [info, effects, palettes, state, fxData] = await Promise.all([
        this.getJson<WledInfo>(h, '/json/info'),
        this.getJson<unknown[]>(h, '/json/eff'),
        this.getJson<unknown[]>(h, '/json/pal'),
        this.getJson<{ seg?: WledSeg[] }>(h, '/json/state'),
        // Optional (WLED ≥ 0.14): effect parameter defaults.
        this.getJson<unknown[]>(h, '/json/fxdata').catch(() => undefined),
      ]);
      h.info = info ?? {};
      h.effects = Array.isArray(effects) ? effects.map(String) : [];
      h.palettes = Array.isArray(palettes) ? palettes.map(String) : [];
      h.segIds = segIdsOf(state);
      h.segLens = segLensOf(state);
      h.segFx = segFxOf(state);
      h.perLed = versionAtLeast(h.info.ver, 0, 10);
      h.customPalettes = typeof h.info.cpalcount === 'number' || versionAtLeast(h.info.ver, 0, 14);
      h.fxData = Array.isArray(fxData) ? fxData.map((x) => (typeof x === 'string' ? x : '')) : [];
      h.customId = h.customPalettes ? await this.findCustomId(h) : undefined;
      if (h.status === 'down') log.info(`wled: ${h.host} is reachable again`);
      h.status = 'up';
    } catch (err) {
      this.markDown(h, err as Error);
      return;
    } finally {
      h.loading = undefined;
    }
    this.hooks?.refresh();
  }

  private markDown(h: Host, err: Error): void {
    h.lastProbe = this.clock.now();
    if (h.status === 'down') return;
    h.status = 'down';
    this.dropPending(h);
    log.warn(`wled: ${h.host} not reachable: ${err.message}`);
    const name = [...h.lights].map((id) => this.lightOf(id)?.name).find(Boolean) ?? 'WLED';
    this.hooks?.toast(`${name}: WLED is not reachable`);
    this.hooks?.refresh();
  }

  private lightOf(id: string): Light | undefined {
    return typeof this.ctx?.light === 'function' ? this.ctx.light(id) : undefined;
  }

  private target(light: Light): { h: Host; seg: number } | undefined {
    const host = hostOf(light);
    const h = host ? this.hosts.get(host) : undefined;
    if (!h || h.status !== 'up') return undefined;
    const seg = segmentOf(light);
    if (seg !== undefined) return h.segIds.includes(seg) ? { h, seg } : undefined;
    return h.segIds.length === 1 ? { h, seg: h.segIds[0]! } : undefined;
  }

  private async callHa(light: Light | undefined, cmd: DriverCommand, ctx: DriverContext): Promise<void> {
    // HA turns color_temp_kelvin into RGB(W) for WLED lights, so kelvin is passed on when the strip has white.
    const t = light && this.target(light);
    const white = t ? whiteOf(t.h.info, Math.max(0, t.h.segIds.indexOf(t.seg))) : false;
    const l = light && white ? { ...light, capabilities: { ...light.capabilities, color: true, colorTemp: true, brightness: true } } : light;
    const { service, data } = haServiceCall(l, cmd);
    await ctx.callService('light', service, data, { entity_id: cmd.lightId });
  }

  private async setStops(light: Light | undefined, lightId: string, stops: Hs[]): Promise<void> {
    if (!light?.wledHost) throw new Error('no WLED host for this light');
    const h = this.host(hostOf(light)!);
    // Unreachable: already toasted once and the light shows as a bulb; nothing to send.
    if (!(await this.ready(h))) return;
    const t = this.target(light);
    if (!t) throw new Error('gradients are not supported on this light');
    await this.guard(h, () => this.writeStops(h, t.seg, lightId, stops));
    this.scheduleReadBack(h);
  }

  /** Run a request; an unreachable host is marked down (toast once) instead of failing the command. */
  private async guard(h: Host, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      if (err instanceof Unreachable) this.markDown(h, err);
      else throw err;
    }
  }

  private async writeStops(h: Host, seg: number, lightId: string, stops: Hs[]): Promise<void> {
    if (stops.length === 1) {
      if (h.pending?.seg === seg) this.dropPending(h);
      this.fallbackToasted.delete(lightId);
      await this.serial(h, async () => { await this.post(h, { seg: [this.unfreeze(h, seg, { id: seg, col: [hsToRgb(stops[0]!)], pal: 0, fx: 0 })] }); });
      return;
    }
    let use = stops.slice(0, 5);
    if (use.length > 3 && !h.customPalettes) {
      if (!this.fallbackToasted.has(lightId)) {
        this.fallbackToasted.add(lightId);
        this.hooks?.toast(FALLBACK_TOAST, 'info');
      }
      use = use.slice(0, 3);
    } else if (use.length <= 3) {
      this.fallbackToasted.delete(lightId);
    }
    if (use.length <= 3) {
      if (h.pending?.seg === seg) this.dropPending(h);
      const body = this.gradientSeg(h, seg, use);
      await this.serial(h, async () => { await this.post(h, { seg: [this.unfreeze(h, seg, body)] }); });
      return;
    }
    if (h.perLed) {
      // 4–5 stops: paint every LED now (all stops, as the palette will look); upload once the stops settle.
      const stopsNow = use;
      h.pending = { seg, stops: stopsNow, at: this.clock.now(), settle: true };
      this.scheduleUpload(h);
      const posts = ledPosts(seg, perLedColours(stopsNow, this.segLen(h, seg)));
      await this.serial(h, async () => {
        // The preview never changes fx (an fx change starts WLED's effect blend, which can pass through black):
        // a segment not on the Palette effect yet gets it (still, tt 0) first, the "i" posts leave fx alone.
        const { fx, ...still } = this.gradientFx(h);
        if (fx !== undefined && h.segFx.get(seg) !== fx) await this.post(h, { tt: 0, seg: [{ id: seg, fx, ...still }] });
        h.painted.set(seg, stopsNow);
        for (const body of posts) await this.post(h, body);
      });
      return;
    }
    // No per-LED writes: upload at most once per uploadMs, live 3-stop previews in between.
    h.pending = { seg, stops: use, at: this.clock.now(), settle: false };
    const due = h.lastUpload + this.o.uploadMs - this.clock.now();
    if (due <= 0 && !h.uploading && h.uploadTimer === undefined) {
      await this.flushUpload(h);
      return;
    }
    const body = { seg: [this.gradientSeg(h, seg, use.slice(0, 3))] };
    await this.serial(h, async () => { await this.post(h, body); });
    this.scheduleUpload(h);
  }

  /** Run a state write after the ones queued before it (one at a time per host, in call order). */
  private serial<T>(h: Host, fn: () => Promise<T>): Promise<T> {
    const run = h.queue.then(fn);
    h.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  /** Add frz: false to a segment write when we froze that segment with a per-LED preview. */
  private unfreeze<T extends Record<string, unknown>>(h: Host, seg: number, body: T): T {
    if (!h.painted.has(seg)) return body;
    h.painted.delete(seg);
    return { ...body, frz: false };
  }

  /** LEDs of a segment: stop - start from /json/state, else the device's LED count. */
  private segLen(h: Host, seg: number): number {
    const n = h.segLens.get(seg) ?? h.info.leds?.count;
    return typeof n === 'number' && n > 0 ? Math.min(Math.round(n), 4096) : 1;
  }

  private gradientSeg(h: Host, seg: number, stops: Hs[]): Record<string, unknown> {
    const pal = h.palettes.indexOf(GRADIENT_PALETTE);
    if (pal < 0) throw new Error(`this strip has no "${GRADIENT_PALETTE}" palette`);
    return { id: seg, col: gradientColours(stops), pal, ...this.gradientFx(h) };
  }

  /** The Palette effect, still (sx 0, no rotation, no animation) and spread once over the strip (ix = Size). */
  private gradientFx(h: Host): Record<string, number | boolean> {
    const fx = h.effects.indexOf(GRADIENT_EFFECT);
    if (fx < 0) return {};
    const ix = fxDefaults(h.fxData[fx]).ix ?? GRADIENT_SIZE;
    return { fx, sx: 0, ix, c1: 0, o1: false, o2: false, o3: false };
  }

  /** Id of palette0.json: custom entries of /json/palx (ids at or above the built-in count, on the pages from the
   * built-ins' end to the last). The one whose stops match ours, else 255 when listed (0.14/0.15: 255 - N), else the
   * lowest (WLED 16: from 200). 255 when palx lists none (older firmware, or nothing uploaded yet). */
  private async findCustomId(h: Host): Promise<number> {
    const builtIn = h.palettes.length || h.info.palcount || 0;
    const found: { id: number; stops?: Hs[] }[] = [];
    try {
      let last = Math.floor(builtIn / PALX_PAGE);
      for (let page = last; page <= last && page < 64; page++) {
        const r = await this.getJson<{ m?: unknown; p?: Record<string, unknown> }>(h, `/json/palx?page=${page}`);
        if (typeof r?.m === 'number' && Number.isInteger(r.m)) last = r.m;
        for (const [k, v] of Object.entries(r?.p ?? {})) {
          const id = Number(k);
          if (Number.isInteger(id) && id >= builtIn && id <= 255 && !found.some((f) => f.id === id)) found.push({ id, stops: palxStops(v) });
        }
      }
    } catch (err) {
      log.debug(`wled: ${h.host} /json/palx: ${(err as Error).message}`);
    }
    if (!found.length) return CUSTOM_PALETTE_ID;
    const ours = h.palette ? found.find((f) => f.stops && sameStops(f.stops, h.palette!)) : undefined;
    if (ours) return ours.id;
    if (found.some((f) => f.id === CUSTOM_PALETTE_ID)) return CUSTOM_PALETTE_ID;
    return Math.min(...found.map((f) => f.id));
  }

  /** Arm the upload of the pending palette: when the rate limit allows and (per-LED previews) the stops settled.
   * A settling write re-arms the timer; otherwise a running timer stays. */
  private scheduleUpload(h: Host): void {
    const p = h.pending;
    if (h.uploading || !p || this.closed) return;
    if (h.uploadTimer !== undefined) {
      if (!p.settle) return;
      this.clock.clearTimeout(h.uploadTimer);
    }
    const now = this.clock.now();
    const wait = Math.max(0, h.lastUpload + this.o.uploadMs - now, p.settle ? p.at + this.o.settleMs - now : 0);
    h.uploadTimer = this.clock.setTimeout(() => {
      h.uploadTimer = undefined;
      this.guard(h, () => this.flushUpload(h)).catch((err: Error) => {
        log.warn(`wled: palette upload to ${h.host} failed: ${err.message}`);
        this.hooks?.toast(`WLED palette upload failed: ${err.message}`);
      });
    }, wait);
  }

  private dropPending(h: Host): void {
    delete h.pending;
    if (h.uploadTimer !== undefined) {
      this.clock.clearTimeout(h.uploadTimer);
      h.uploadTimer = undefined;
    }
  }

  /** Upload the pending palette and select it on its segment (queued after earlier writes, e.g. a preview). */
  private async flushUpload(h: Host): Promise<void> {
    const p = h.pending;
    if (!p) return;
    delete h.pending;
    h.lastUpload = h.lastWrite = this.clock.now();
    const run = this.serial(h, async () => {
      const form = new FormData();
      form.append('data', new Blob([JSON.stringify(paletteFile(p.stops))], { type: 'application/json' }), CUSTOM_PALETTE_FILE);
      await this.request(h, '/upload', { method: 'POST', body: form });
      h.palette = p.stops;
      // The id can change with the upload (WLED 16 lists a first custom palette only once it exists).
      const pal = (h.customId = await this.findCustomId(h));
      // One post: frz: false ends a per-LED preview (WLED freezes a segment painted with "i"), tt 0 (no crossfade
      // from the frozen frame), fx only when the segment isn't on the Palette effect yet (no effect blend).
      const { fx, ...still } = this.gradientFx(h);
      const fxPart = fx !== undefined && h.segFx.get(p.seg) !== fx ? { fx } : {};
      const state = await this.post(h, { tt: 0, seg: [{ id: p.seg, col: gradientColours(p.stops), pal, ...fxPart, ...still, frz: false }], v: true });
      h.painted.delete(p.seg);
      const got = state?.seg?.find((s) => (s.id ?? 0) === p.seg)?.pal;
      if (typeof got === 'number' && got !== pal) {
        log.warn(`wled: ${h.host} rejected custom palette id ${pal} on segment ${p.seg} (it answers pal ${got})`);
      }
    });
    h.uploading = run;
    try {
      await run;
    } finally {
      h.uploading = undefined;
      this.scheduleUpload(h);
      this.scheduleReadBack(h);
    }
  }

  private scheduleReadBack(h: Host): void {
    if (this.closed) return;
    if (h.readTimer !== undefined) this.clock.clearTimeout(h.readTimer);
    h.readTimer = this.clock.setTimeout(() => {
      h.readTimer = undefined;
      void this.readBack(h);
    }, this.o.readBackMs);
  }

  private schedulePoll(): void {
    if (this.closed || this.clients === 0) return;
    this.pollTimer = this.clock.setTimeout(() => {
      this.pollTimer = undefined;
      this.schedulePoll();
      void this.poll();
    }, this.o.pollMs);
  }

  /** Read /json/state and publish the stops of this host's strips that differ from the stored ones. */
  private async readBack(h: Host): Promise<void> {
    // A palette upload is due or running: read after it (flushUpload schedules that).
    if (h.status !== 'up' || h.pending || h.uploading || h.uploadTimer !== undefined) return;
    let state: { seg?: WledSeg[] };
    try {
      state = await this.getJson<{ seg?: WledSeg[] }>(h, '/json/state');
    } catch (err) {
      if (err instanceof Unreachable) this.markDown(h, err);
      else log.debug(`wled: read-back from ${h.host} failed: ${(err as Error).message}`);
      return;
    }
    const segIds = segIdsOf(state);
    h.segLens = segLensOf(state);
    h.segFx = segFxOf(state);
    if (segIds.join() !== h.segIds.join()) {
      h.segIds = segIds;
      this.hooks?.refresh();
    }
    for (const id of h.lights) {
      const light = this.lightOf(id);
      if (!light) {
        h.lights.delete(id);
        continue;
      }
      const t = this.target(light);
      const seg = t && state.seg?.find((s) => (s.id ?? 0) === t.seg);
      if (!seg) continue;
      const stops = await this.stopsOf(h, seg, t.seg);
      if (!stops) continue;
      const cur = this.hooks?.stopsOf(id);
      if (cur && sameStops(cur, stops)) continue;
      this.hooks?.publishStops(id, stops);
    }
  }

  /** Stops a segment shows: Solid → its colour; Color Gradient → 2–3 colours; our custom palette → its stops.
   * A frozen segment (our per-LED preview) shows the stops we painted (unknown when it isn't ours). */
  private async stopsOf(h: Host, seg: WledSeg, id: number): Promise<Hs[] | undefined> {
    if (seg.frz === true || h.painted.has(id)) return h.painted.get(id);
    const col = (seg.col ?? []).map(toRgb);
    if (seg.fx === 0) return [rgbToHs(col[0] ?? [0, 0, 0])];
    if (seg.pal !== undefined && seg.pal === h.palettes.indexOf(GRADIENT_PALETTE)) {
      const [a = [0, 0, 0], b = [0, 0, 0], c = [0, 0, 0]] = col as Rgb[];
      return near(b, mix(a, c), 2) ? [rgbToHs(a), rgbToHs(c)] : [rgbToHs(a), rgbToHs(b), rgbToHs(c)];
    }
    if (seg.pal === (h.customId ?? CUSTOM_PALETTE_ID) && h.customPalettes) {
      if (h.palette === undefined) {
        try {
          h.palette = paletteStops(await this.getJson<unknown>(h, `/${CUSTOM_PALETTE_FILE}`)) ?? null;
        } catch {
          h.palette = null;
        }
      }
      return h.palette ?? undefined;
    }
    return undefined;
  }

  private async request(h: Host, path: string, init: RequestInit = {}): Promise<Response> {
    const f = typeof this.ctx?.fetch === 'function' ? this.ctx.fetch : fetch;
    let res: Response;
    try {
      res = await f(`http://${h.host}${path}`, { ...init, signal: AbortSignal.timeout(this.o.timeoutMs) });
    } catch (err) {
      throw new Unreachable((err as Error).message);
    }
    if (!res.ok) throw new Error(`WLED ${path}: HTTP ${res.status}`);
    return res;
  }

  private async getJson<T>(h: Host, path: string): Promise<T> {
    return (await (await this.request(h, path)).json()) as T;
  }

  /** POST /json/state; with `v: true` in the body the device answers its full state (returned). */
  private async post(h: Host, body: Record<string, unknown>): Promise<{ seg?: WledSeg[] } | undefined> {
    h.lastWrite = this.clock.now();
    const res = await this.request(h, '/json/state', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (Array.isArray(body.seg)) {
      (body.seg as WledSeg[]).forEach((s, i) => {
        if (typeof s.fx === 'number') h.segFx.set(typeof s.id === 'number' ? s.id : i, s.fx);
      });
    }
    if (!body.v) {
      await res.arrayBuffer();
      return undefined;
    }
    try {
      return (await res.json()) as { seg?: WledSeg[] };
    } catch {
      return undefined;
    }
  }
}

/** Slider/option defaults of a /json/fxdata entry ("Shift,Size,...;;!;12;ix=112,c1=0,o1=1"): { ix: 112, c1: 0, o1: 1 }. */
export function fxDefaults(entry: string | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const kv of (entry ?? '').split(';')[4]?.split(',') ?? []) {
    const [k, v] = kv.split('=');
    if (k && v !== undefined && /^-?\d+$/.test(v.trim())) out[k.trim()] = Number(v);
  }
  return out;
}

/** Stops of a /json/palx entry: [[pos, r, g, b], ...] (custom and gradient palettes); undefined otherwise. */
function palxStops(v: unknown): Hs[] | undefined {
  if (!Array.isArray(v) || !v.length || !v.every((x) => Array.isArray(x) && x.length >= 4 && x.every((n) => typeof n === 'number'))) return undefined;
  return (v as number[][]).map((x) => rgbToHs([x[1]!, x[2]!, x[3]!]));
}

function segIdsOf(state: { seg?: WledSeg[] } | undefined): number[] {
  return Array.isArray(state?.seg) ? state.seg.map((s, i) => (typeof s.id === 'number' ? s.id : i)) : [];
}

/** Effect (fx) per segment id. */
function segFxOf(state: { seg?: WledSeg[] } | undefined): Map<number, number> {
  const out = new Map<number, number>();
  (Array.isArray(state?.seg) ? state.seg : []).forEach((s, i) => {
    if (typeof s.fx === 'number') out.set(typeof s.id === 'number' ? s.id : i, s.fx);
  });
  return out;
}

/** LEDs per segment id: stop - start, else len (segments without either are left out). */
function segLensOf(state: { seg?: WledSeg[] } | undefined): Map<number, number> {
  const out = new Map<number, number>();
  (Array.isArray(state?.seg) ? state.seg : []).forEach((s, i) => {
    const n = typeof s.start === 'number' && typeof s.stop === 'number' ? s.stop - s.start : s.len;
    if (typeof n === 'number' && n > 0) out.set(typeof s.id === 'number' ? s.id : i, n);
  });
  return out;
}

/** Colours of `count` LEDs showing the stops as WLED renders our palette0.json: stops evenly spaced over palette
 * positions 0..255 (as paletteFile), LEDs evenly spread over 0..255, linear RGB in between. */
export function perLedColours(stops: Hs[], count: number): Rgb[] {
  const rgb = stops.map(hsToRgb);
  const n = rgb.length;
  const pos = rgb.map((_, i) => (n > 1 ? Math.round((i * 255) / (n - 1)) : 0));
  const out: Rgb[] = [];
  for (let j = 0; j < count; j++) {
    const x = count > 1 ? (j * 255) / (count - 1) : 0;
    let k = 0;
    while (k < n - 2 && x > pos[k + 1]!) k++;
    const a = rgb[k]!;
    const b = rgb[Math.min(k + 1, n - 1)]!;
    const span = (pos[k + 1] ?? pos[k]!) - pos[k]!;
    const f = span > 0 ? Math.min(1, Math.max(0, (x - pos[k]!) / span)) : 0;
    out.push([0, 1, 2].map((c) => Math.round(a[c]! + (b[c]! - a[c]!) * f)) as Rgb);
  }
  return out;
}

const hex = (c: Rgb) => c.map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();

/** Per-LED state posts for a segment: {tt: 0, seg:[{id, i}]} (no fx), at most LEDS_PER_POST LEDs each. "i" holds hex
 * colours for consecutive LEDs; a run of 3+ equal colours is a range [start, stop, "RRGGBB"]; later posts start
 * with their first LED index. */
export function ledPosts(seg: number, colours: Rgb[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (let from = 0; from < colours.length; from += LEDS_PER_POST) {
    const to = Math.min(colours.length, from + LEDS_PER_POST);
    const i: (string | number)[] = [];
    // WLED paints a bare colour at the LED after the previous one (0 first): a later post names its first LED.
    let named = from === 0;
    for (let j = from; j < to; ) {
      const c = hex(colours[j]!);
      let e = j + 1;
      while (e < to && hex(colours[e]!) === c) e++;
      if (e - j >= 3) i.push(j, e, c);
      else {
        if (!named) i.push(j);
        for (let k = j; k < e; k++) i.push(c);
      }
      named = true;
      j = e;
    }
    // No fx (a frozen segment ignores its effect; an fx change would start an effect blend); tt 0: no crossfade.
    out.push({ tt: 0, seg: [{ id: seg, i }] });
  }
  return out;
}

export function isWledDriver(d: unknown): d is WledDriver {
  return d instanceof WledDriver;
}
