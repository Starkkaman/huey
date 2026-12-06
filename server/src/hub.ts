// Browser websocket protocol (docs/PROTOCOL.md): hello + snapshot on connect, batched light patches,
// intents → drivers through the per-light rate limiter.
import type { WebSocket } from 'ws';
import type { DriverCommand } from './drivers/types.js';
import type { EffectRegistry } from './effects.js';
import { EFFECT_NAMES } from './engine/builtins.js';
import type { RateLimiter, Clock } from './limiter.js';
import type { Live } from './live.js';
import { log } from './log.js';
import type { ColourSource, DriverStatus, EffectParams, Hs, LightPatch, ServerMessage, Settings, Snapshot } from './protocol.js';
import { applySettingsPatch, MAX_STOPS, parseHs, SettingsError } from './settings.js';
import type { Store } from './store.js';

export const VERSION = '0.2.3';
/** Light patches go out at most this often (≤ 10 messages/s). */
export const PATCH_INTERVAL_MS = 100;
/** Test blink: on at full for this long, then restore. */
export const TEST_BLINK_MS = 400;
const TOAST_REPEAT_MS = 5000;

export interface HubDeps {
  live: Live;
  limiter: RateLimiter;
  effects: EffectRegistry;
  store: Store;
  callService(domain: string, service: string, data?: Record<string, unknown>, target?: Record<string, unknown>): Promise<unknown>;
  clock: Clock;
  /** User drivers (absent when no drivers folder is configured). */
  drivers?: { status(): DriverStatus[]; load(): Promise<unknown> };
  /** Colour sources (engine/sources.ts); 'list' when they change. */
  sources?: { list(): ColourSource[]; on(event: 'list', fn: () => void): unknown };
  /** Called after settings changed. */
  onSettings?: () => void;
  /** Is the Home Assistant link up? (sent to browsers as `ha` after hello) */
  haConnected?: () => boolean;
}

/** One command per entity and action: duplicates merge (later fields win); a light group and its members never both get
 *  one. The group alone when its listed members want the same as the group; otherwise the members alone (members the
 *  action left out get the group's values). */
export function onePerEntity(cmds: DriverCommand[], light: (id: string) => { members?: string[] } | undefined): DriverCommand[] {
  const by = new Map<string, DriverCommand>();
  for (const c of cmds) by.set(c.lightId, { ...(by.get(c.lightId) ?? {}), ...c });
  const val = (c: DriverCommand) => JSON.stringify([c.on, c.hs, c.kelvin, c.brightness, c.stops, c.transition]);
  for (const gid of [...by.keys()]) {
    const g = by.get(gid);
    const members = g ? (light(gid)?.members ?? []) : [];
    const listed = members.filter((m) => by.has(m));
    if (!g || !listed.length) continue;
    if (listed.every((m) => val(by.get(m)!) === val(g))) {
      for (const m of listed) by.delete(m);
      continue;
    }
    by.delete(gid);
    for (const m of members) if (!by.has(m) && light(m)) by.set(m, { ...g, lightId: m });
  }
  return [...by.values()];
}

class BadRequest extends Error {}

type Msg = Record<string, unknown>;

const isObj = (v: unknown): v is Msg => typeof v === 'object' && v !== null && !Array.isArray(v);

function num(v: unknown, name: string, min: number, max: number): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new BadRequest(`${name} must be a number`);
  return Math.min(max, Math.max(min, v));
}

function hsField(v: unknown, name = 'hs'): Hs | undefined {
  if (v === undefined || v === null) return undefined;
  const hs = parseHs(v);
  if (!hs) throw new BadRequest(`${name} must be [hue 0..360, saturation 0..1]`);
  return hs;
}

function stopsField(v: unknown): Hs[] {
  if (!Array.isArray(v) || v.length < 1 || v.length > MAX_STOPS) throw new BadRequest(`stops must be 1..${MAX_STOPS} [h, s] pairs`);
  return v.map((x) => hsField(x, 'stop')!);
}

function params(v: unknown): EffectParams {
  if (v === undefined) return {};
  if (!isObj(v)) throw new BadRequest('params must be an object');
  for (const [k, x] of Object.entries(v))
    if (!['number', 'string', 'boolean'].includes(typeof x)) throw new BadRequest(`param ${k} must be a number, string or boolean`);
  return v as EffectParams;
}

function str(v: unknown, name: string): string {
  if (typeof v !== 'string' || !v) throw new BadRequest(`${name} must be a non-empty string`);
  return v;
}

export function sceneSlug(name: string): string {
  const s = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 50);
  return s || 'huey_scene';
}

export class Hub {
  private browsers = new Set<WebSocket>();
  private patches = new Map<string, LightPatch>();
  private needSnapshot = false;
  private flushTimer: unknown;
  private lastFlush = -Infinity;
  private lastToast = new Map<string, number>();
  private closed = false;

  constructor(private d: HubDeps) {
    d.live.on('structure', () => {
      this.needSnapshot = true;
      this.patches.clear();
      this.scheduleFlush();
    });
    d.live.on('patches', (list: LightPatch[]) => {
      for (const p of list) this.patches.set(p.id, { ...(this.patches.get(p.id) ?? {}), ...p });
      this.scheduleFlush();
    });
    d.effects.on('change', () => this.broadcast({ type: 'effects', effects: d.effects.list() }));
    d.sources?.on('list', () => {
      this.needSnapshot = true;
      this.scheduleFlush();
    });
  }

  private snapshot(): Snapshot {
    return { ...this.d.live.snapshot(this.d.effects.list()), sources: this.d.sources?.list() ?? [] };
  }

  get settings(): Settings {
    return this.d.store.data.settings;
  }

  attach(ws: WebSocket) {
    this.browsers.add(ws);
    ws.on('close', () => this.browsers.delete(ws));
    this.send(ws, { type: 'hello', version: VERSION, settings: this.settings, wizardDone: this.settings.wizardDone, drivers: this.driverStatus() });
    this.send(ws, { type: 'snapshot', ...this.snapshot() });
    if (this.d.haConnected) this.send(ws, { type: 'ha', connected: this.d.haConnected() });
    ws.on('message', (raw) => {
      let msg: unknown;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!isObj(msg)) return;
      void this.handle(ws, msg);
    });
  }

  toast(text: string, kind: 'info' | 'error' = 'error') {
    const now = this.d.clock.now();
    if (now - (this.lastToast.get(text) ?? -Infinity) < TOAST_REPEAT_MS) return;
    this.lastToast.set(text, now);
    this.broadcast({ type: 'toast', text, kind });
  }

  /** The Home Assistant link went down or came back: browsers show or clear their banner. */
  haLink(connected: boolean) {
    if (!this.closed) this.broadcast({ type: 'ha', connected });
  }

  /** User driver status changed (e.g. a runtime error): resend settings + drivers to everyone. */
  driversChanged() {
    if (this.closed) return;
    queueMicrotask(() => this.broadcast({ type: 'settings', settings: this.settings, drivers: this.driverStatus() }));
  }

  private driverStatus(): DriverStatus[] {
    return this.d.drivers?.status() ?? [];
  }

  close() {
    this.closed = true;
    if (this.flushTimer !== undefined) this.d.clock.clearTimeout(this.flushTimer);
    for (const b of this.browsers) b.terminate();
    this.browsers.clear();
  }

  private send(ws: WebSocket, msg: ServerMessage) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  }

  private broadcast(msg: ServerMessage) {
    const raw = JSON.stringify(msg);
    for (const b of this.browsers) if (b.readyState === b.OPEN) b.send(raw);
  }

  private scheduleFlush() {
    if (this.closed || this.flushTimer !== undefined) return;
    const wait = Math.max(0, this.lastFlush + PATCH_INTERVAL_MS - this.d.clock.now());
    this.flushTimer = this.d.clock.setTimeout(() => {
      this.flushTimer = undefined;
      this.flush();
    }, wait);
  }

  private flush() {
    this.lastFlush = this.d.clock.now();
    if (this.needSnapshot) {
      this.needSnapshot = false;
      this.patches.clear();
      this.broadcast({ type: 'snapshot', ...this.snapshot() });
    } else if (this.patches.size) {
      const lights = [...this.patches.values()];
      this.patches.clear();
      this.broadcast({ type: 'lights', lights });
    }
  }

  private async handle(ws: WebSocket, msg: Msg) {
    const id = typeof msg.id === 'number' || typeof msg.id === 'string' ? msg.id : undefined;
    const reply = (extra: { ok: boolean; error?: string; runId?: string }) => {
      if (id !== undefined) this.send(ws, { type: 'result', id, ...extra });
    };
    try {
      const extra = await this.dispatch(msg);
      reply({ ok: true, ...(extra ?? {}) });
    } catch (err) {
      if (!(err instanceof BadRequest || err instanceof SettingsError)) log.warn(`${String(msg.type)}: ${(err as Error).message}`);
      reply({ ok: false, error: (err as Error).message });
    }
  }

  private knownLights(v: unknown): string[] {
    if (!Array.isArray(v) || v.length === 0 || !v.every((x) => typeof x === 'string')) throw new BadRequest('lightIds must be a non-empty list');
    const ids = [...new Set(v as string[])];
    const unknown = ids.filter((x) => !this.d.live.light(x));
    if (unknown.length) throw new BadRequest(`unknown light: ${unknown.join(', ')}`);
    return ids;
  }

  /** Handle one message; resolves with extra result fields, throws for an error result. */
  private async dispatch(msg: Msg): Promise<{ runId?: string } | void> {
    const { live, limiter, effects } = this.d;
    switch (msg.type) {
      case 'ping':
        return;
      case 'set': {
        const ids = this.knownLights(msg.lightIds);
        const base = this.values(msg);
        const transition = num(msg.transition, 'transition', 0, 300);
        if (base.hs === undefined && base.kelvin === undefined && base.brightness === undefined) throw new BadRequest('set needs hs, kelvin or brightness');
        effects.removeLights(ids);
        const one = ids.map((lightId): DriverCommand => ({ lightId, ...base, ...(transition !== undefined ? { transition } : {}) }));
        for (const c of onePerEntity(one, (x) => live.light(x))) limiter.submit(c);
        return;
      }
      case 'setMany': {
        if (!Array.isArray(msg.items) || msg.items.length === 0) throw new BadRequest('items must be a non-empty list');
        const transition = num(msg.transition, 'transition', 0, 300);
        const cmds: DriverCommand[] = [];
        const storeStops: Record<string, Hs[]> = {};
        for (const item of msg.items as unknown[]) {
          if (!isObj(item)) throw new BadRequest('item must be an object');
          const [lightId] = this.knownLights([item.lightId]);
          const base = this.values(item);
          const stops = item.stops === undefined ? undefined : stopsField(item.stops);
          if (stops) storeStops[lightId!] = stops;
          const cmd: DriverCommand = { lightId: lightId!, ...base };
          if (stops && live.light(lightId!)?.kind === 'strip') cmd.stops = stops;
          if (transition !== undefined) cmd.transition = transition;
          if (cmd.hs || cmd.kelvin !== undefined || cmd.brightness !== undefined || cmd.stops) cmds.push(cmd);
        }
        effects.removeLights(msg.items.map((i) => (i as Msg).lightId as string));
        for (const c of onePerEntity(cmds, (x) => live.light(x))) limiter.submit(c);
        if (Object.keys(storeStops).length) await this.saveStops(storeStops);
        return;
      }
      case 'power': {
        const ids = this.knownLights(msg.lightIds);
        if (typeof msg.on !== 'boolean') throw new BadRequest('on must be true or false');
        if (!msg.on) effects.removeLights(ids);
        for (const c of onePerEntity(ids.map((lightId) => ({ lightId, on: msg.on as boolean })), (x) => live.light(x))) limiter.submit(c);
        return;
      }
      case 'stops': {
        const [lightId] = this.knownLights([msg.lightId]);
        const stops = stopsField(msg.stops);
        await this.saveStops({ [lightId!]: stops });
        const light = live.light(lightId!);
        if (light?.kind !== 'strip') throw new BadRequest('stored; gradients are not supported yet for this light');
        effects.removeLights([lightId!]);
        limiter.submit({ lightId: lightId!, stops });
        return;
      }
      case 'scene': {
        const sceneId = str(msg.sceneId, 'sceneId');
        if (!live.hasScene(sceneId)) throw new BadRequest(`unknown scene: ${sceneId}`);
        const members = live.sceneMembers(sceneId);
        // The scene wins over queued commands and running effects on its lights.
        for (const m of members) limiter.cancel(m);
        effects.removeLights(members);
        await this.d.callService('scene', 'turn_on', {}, { entity_id: sceneId });
        return;
      }
      case 'sceneSave': {
        const name = str(msg.name, 'name').slice(0, 80);
        const ids =
          msg.lightIds === undefined
            ? live.lightIds().filter((x) => !live.light(x)?.members)
            : this.knownLights(msg.lightIds);
        await this.d.callService('scene', 'create', { scene_id: sceneSlug(name), snapshot_entities: ids });
        return;
      }
      case 'settings':
        await this.saveSettings(applySettingsPatch(this.settings, msg.patch));
        return;
      case 'wizardDone':
        await this.saveSettings({ ...this.settings, wizardDone: true });
        return;
      case 'test': {
        const [lightId] = this.knownLights([msg.lightId]);
        await this.testBlink(lightId!);
        return;
      }
      case 'driversReload': {
        if (!this.d.drivers) throw new BadRequest('user drivers are not enabled (no drivers folder)');
        await this.d.drivers.load();
        live.refresh();
        this.broadcast({ type: 'settings', settings: this.settings, drivers: this.driverStatus() });
        return;
      }
      case 'effectStart': {
        const effect = str(msg.effect, 'effect');
        if (!EFFECT_NAMES.includes(effect)) throw new BadRequest(`unknown effect: ${effect}`);
        const ids = this.knownLights(msg.lightIds);
        for (const l of ids) limiter.cancel(l);
        const run = effects.start(effect, ids, params(msg.params));
        return { runId: run.runId };
      }
      case 'effectStop':
        if (!effects.stop(str(msg.runId, 'runId'))) throw new BadRequest('unknown runId');
        return;
      case 'effectParams':
        if (!effects.setParams(str(msg.runId, 'runId'), params(msg.params))) throw new BadRequest('unknown runId');
        return;
      default:
        throw new BadRequest(`unknown message type: ${String(msg.type)}`);
    }
  }

  private values(m: Msg): Pick<DriverCommand, 'hs' | 'kelvin' | 'brightness'> {
    const out: Pick<DriverCommand, 'hs' | 'kelvin' | 'brightness'> = {};
    const hs = hsField(m.hs);
    const kelvin = num(m.kelvin, 'kelvin', 1000, 20000);
    const brightness = num(m.brightness, 'brightness', 0, 1);
    if (hs) out.hs = hs;
    else if (kelvin !== undefined) out.kelvin = kelvin;
    if (brightness !== undefined) out.brightness = brightness;
    return out;
  }

  /** The store takes the new settings in memory at once (a new client's hello already sees them), so tell the
   *  clients right away too, in patch order, and only then wait for the disk write. Broadcasting after the write
   *  let a slow fsync deliver an older echo after a client's newer local change, which reverted it (a room reorder
   *  followed by a drag sent an order built on the stale rows). */
  private async saveSettings(next: Settings) {
    const write = this.d.store.update({ settings: next });
    this.broadcast({ type: 'settings', settings: next, drivers: this.driverStatus() });
    this.d.live.refresh();
    this.d.onSettings?.();
    await write;
  }

  private async saveStops(patch: Record<string, Hs[]>) {
    await this.d.store.update({ stops: { ...this.d.store.data.stops, ...patch } });
    this.d.live.refresh();
  }

  /** On at full for TEST_BLINK_MS, then back to the state it had. */
  private async testBlink(lightId: string) {
    const l = this.d.live.light(lightId)!;
    const restore: DriverCommand = !l.on
      ? { lightId, on: false, transition: 0 }
      : {
          lightId,
          brightness: l.brightness,
          transition: 0,
          ...(l.mode === 'colour' && l.hs ? { hs: l.hs } : l.mode === 'white' && l.kelvin !== undefined ? { kelvin: l.kelvin } : {}),
        };
    this.d.limiter.submit({ lightId, on: true, brightness: 1, transition: 0 });
    await new Promise<void>((resolve) => this.d.clock.setTimeout(resolve, TEST_BLINK_MS));
    this.d.limiter.submit(restore);
  }
}
