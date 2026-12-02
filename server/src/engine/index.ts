// Effects engine (docs/SPEC.md → Engine): animates the runs in the EffectRegistry on the server, with or without
// browsers. Every run light has its own timer; each step goes through the global gate (≤ 8 commands/s across
// non-WLED lights, fair queueing) and the per-light rate limiter, with a transition ≈ the gap so bulbs glide.
// Strips in a bulb effect run the WLED twin natively when the strip lists it, else get stops. Runs are persisted
// (store `effects`) and resume after a restart. The registry is the source of truth: the engine follows its
// 'change' events (start, stop, params, lights leaving) and writes back progress and timed ends.
import type { DriverCommand } from '../drivers/types.js';
import type { NativeEffect } from '../drivers/wled.js';
import type { EffectRegistry } from '../effects.js';
import type { Clock } from '../limiter.js';
import { log } from '../log.js';
import type { EffectParams, EffectState, Hs, Light, Settings } from '../protocol.js';
import { EFFECTS, EFFECT_NAMES, num, type Colour, type EffectDef, type LightCtx, type Step } from './builtins.js';
import { clamp, clamp01, hashSeed, rng } from './colour.js';
import { Gate, GLOBAL_PER_SECOND } from './gate.js';
import type { Sources } from './sources.js';
import { assign, between, syncOptions, transform, type SyncColour } from './sync.js';

export { EFFECT_NAMES } from './builtins.js';

/** A run as stored in huey.json: the wire state + when it started (clock ms). */
export interface PersistedRun extends EffectState {
  startedAt: number;
}

export interface EngineLights {
  light(id: string): Light | undefined;
  driverId(id: string): string | undefined;
  /** The per-light limiter interval (ms). */
  intervalFor(id: string): number;
}

export interface EngineDeps {
  clock: Clock;
  effects: EffectRegistry;
  lights: EngineLights;
  limiter: { submit(cmd: DriverCommand): void; cancel(lightId: string): void };
  sources: Sources;
  /** WLED native effect (absent without a WLED driver). */
  native?: (lightId: string, effect: NativeEffect) => Promise<void>;
  storedStops(lightId: string): Hs[] | undefined;
  settings(): Settings;
  persist(runs: PersistedRun[]): void;
  toast?(text: string): void;
  /** Global cap (commands/s across non-WLED lights), default 8. */
  perSecond?: number;
}

/** Effects that stop on their own after settings.effectMaxHours (default 6); drift and sync run until stopped. */
export const UNLIMITED = new Set(['drift', 'sync']);
export const DEFAULT_MAX_HOURS = 6;
const WATCH_MS = 1000;
const RETRY_MS = 1000;
/** How long a WLED light may still be loading its caps before it is treated as a plain bulb. */
const WLED_WAIT_TRIES = 10;
const SYNC_FLOOR_MS = 2000;
/** Share of a step's gap its transition takes, per driver via settings.rateLimits.transitionRatio: a transition as
 * long as the gap runs into the next command, which makes some (Zigbee) bulbs stutter. */
export const DEFAULT_TRANSITION_RATIO = 0.85;
/** Shortest gap-derived transition (s); never longer than the gap itself. */
export const MIN_TRANSITION_S = 0.4;

type Mode = 'steps' | 'native' | 'sync' | 'skip';

interface Task {
  id: string;
  index: number;
  group: number;
  mode?: Mode;
  ctx?: LightCtx;
  t0: number;
  timer?: unknown;
  due: number;
  tries: number;
  done: boolean;
}

interface Run {
  state: EffectState;
  startedAt: number;
  seed: number;
  /** Rooms of the run's lights (in order); staggered drift spreads over them, or over the lights in one room. */
  rooms: string[];
  groups: number;
  tasks: Map<string, Task>;
  paramsKey: string;
  watch?: unknown;
  /** sync: last applied palette+options key, rotation, last apply time, current light colours. */
  sync: { key?: string; shift: number; last: number; colours?: SyncColour[] };
}

const paramsKey = (p: EffectParams) => JSON.stringify(Object.entries(p).filter(([k]) => k !== 'progress').sort(([a], [b]) => a.localeCompare(b)));

export class Engine {
  private runs = new Map<string, Run>();
  private started = new Map<string, number>();
  private gate: Gate;
  private persistKey = '';
  private closed = false;

  constructor(private d: EngineDeps) {
    this.gate = new Gate(d.clock, (cmd) => d.limiter.submit(cmd), d.perSecond ?? GLOBAL_PER_SECOND);
    d.effects.on('change', () => this.reconcile());
    d.sources.on('palette', (id: string) => {
      for (const run of this.runs.values()) if (run.state.effect === 'sync' && run.state.params.sourceId === id) this.syncCheck(run);
    });
  }

  /** Runs read from the store: dropped when unknown, too old, or a timed effect that is already over. */
  restore(saved: unknown): void {
    if (!Array.isArray(saved)) return;
    const now = this.d.clock.now();
    for (const r of saved as Partial<PersistedRun>[]) {
      if (!r || typeof r.runId !== 'string' || typeof r.effect !== 'string' || !EFFECT_NAMES.includes(r.effect)) continue;
      if (!Array.isArray(r.lightIds) || !r.lightIds.length || !r.lightIds.every((x) => typeof x === 'string')) continue;
      if (typeof r.params !== 'object' || r.params === null || typeof r.startedAt !== 'number') continue;
      const params = r.params;
      const def = EFFECTS[r.effect];
      const age = now - r.startedAt;
      if (age > this.maxMs(r.effect) || (def?.durationMs && age >= def.durationMs(params))) continue;
      this.started.set(r.runId, Math.min(now, r.startedAt));
      this.d.effects.restore({ runId: r.runId, effect: r.effect, lightIds: r.lightIds, params, ...(r.effect === 'native' ? { native: true } : {}) });
      log.info(`effect ${r.effect} resumed on ${r.lightIds.length} light(s)`);
    }
  }

  close(): void {
    this.closed = true;
    for (const run of this.runs.values()) this.clearRun(run);
    this.runs.clear();
    this.gate.close();
  }

  /** Commands waiting for the global gate (diagnostics/tests). */
  waiting(): number {
    return this.gate.waiting();
  }

  // ---- registry → runs ----

  private reconcile(): void {
    if (this.closed) return;
    const list = this.d.effects.list();
    const live = new Set(list.map((r) => r.runId));
    const claimed = new Set(list.flatMap((r) => r.lightIds));
    for (const [id, run] of this.runs) if (!live.has(id)) this.endRun(run, claimed);
    for (const st of list) {
      let run = this.runs.get(st.runId);
      const fresh = !run;
      if (!run) run = this.newRun(st);
      for (const [lid, task] of run.tasks) if (!st.lightIds.includes(lid)) this.release(run, task, claimed.has(lid));
      run.state = st;
      if (fresh) {
        st.lightIds.forEach((lid, i) => this.addTask(run, lid, i));
        log.info(`effect ${st.effect} started on ${st.lightIds.length} light(s)`);
        if (st.effect === 'sync') this.syncCheck(run);
      }
      const pk = paramsKey(st.params);
      if (pk !== run.paramsKey) {
        run.paramsKey = pk;
        if (!fresh) this.paramsChanged(run);
      }
    }
    this.persist();
  }

  private newRun(st: EffectState): Run {
    const startedAt = this.started.get(st.runId) ?? this.d.clock.now();
    this.started.set(st.runId, startedAt);
    const rooms: string[] = [];
    for (const id of st.lightIds) {
      const room = this.d.lights.light(id)?.roomId ?? '?';
      if (!rooms.includes(room)) rooms.push(room);
    }
    const run: Run = {
      state: st,
      startedAt,
      seed: hashSeed(st.runId),
      rooms,
      groups: rooms.length > 1 ? rooms.length : st.lightIds.length,
      tasks: new Map(),
      paramsKey: paramsKey(st.params),
      sync: { shift: 0, last: -Infinity },
    };
    this.runs.set(st.runId, run);
    this.scheduleWatch(run);
    return run;
  }

  private addTask(run: Run, id: string, index: number): void {
    const room = this.d.lights.light(id)?.roomId ?? '?';
    const task: Task = { id, index, group: run.rooms.length > 1 ? run.rooms.indexOf(room) : index, t0: 0, due: 0, tries: 0, done: false };
    run.tasks.set(id, task);
    this.schedule(run, task, 0);
  }

  private endRun(run: Run, claimed: Set<string>): void {
    for (const task of run.tasks.values()) this.release(run, task, claimed.has(task.id));
    this.clearRun(run);
    this.runs.delete(run.state.runId);
    this.started.delete(run.state.runId);
    log.info(`effect ${run.state.effect} stopped`);
  }

  private clearRun(run: Run): void {
    if (run.watch !== undefined) this.d.clock.clearTimeout(run.watch);
    for (const t of run.tasks.values()) if (t.timer !== undefined) this.d.clock.clearTimeout(t.timer);
  }

  /** A light leaves a run: no more steps; queued engine commands are dropped; a native strip gets its stops back. */
  private release(run: Run, task: Task, claimedElsewhere: boolean): void {
    if (task.timer !== undefined) this.d.clock.clearTimeout(task.timer);
    task.timer = undefined;
    task.done = true;
    run.tasks.delete(task.id);
    this.gate.cancel(task.id);
    this.d.limiter.cancel(task.id);
    if (task.mode === 'native' && !claimedElsewhere) {
      // Stop the strip's own animation: back to its stored gradient (or its colour as a solid stop). Queued
      // first, so a direct command that took the strip out of the run lands after it (or coalesces into it).
      // When the light is busy (a command in flight), the limiter queues it behind that command.
      const l = this.d.lights.light(task.id);
      const stops = this.d.storedStops(task.id) ?? l?.stops ?? (l?.hs ? [l.hs] : undefined);
      if (stops?.length) this.d.limiter.submit({ lightId: task.id, stops: stops.slice(0, l?.caps.maxStops ?? stops.length) });
    }
  }

  private paramsChanged(run: Run): void {
    const now = this.d.clock.now();
    for (const task of run.tasks.values()) {
      if (task.mode === 'native') void this.startNative(run, task);
      // Pick up big changes (e.g. a faster lap) soon instead of after a long gap.
      else if (task.mode === 'steps' && task.due - now > SYNC_FLOOR_MS) this.schedule(run, task, 0);
    }
    if (run.state.effect === 'sync') {
      run.sync.key = undefined;
      run.sync.last = -Infinity;
      for (const task of run.tasks.values()) if (task.mode === 'sync' && task.timer === undefined && !task.done) this.schedule(run, task, 0);
      this.syncCheck(run);
    }
  }

  private persist(): void {
    const runs: PersistedRun[] = this.d.effects.list().map((st) => ({ ...st, startedAt: this.started.get(st.runId) ?? this.d.clock.now() }));
    const key = JSON.stringify(runs.map((r) => ({ ...r, params: paramsKey(r.params) })));
    if (key === this.persistKey) return;
    this.persistKey = key;
    this.d.persist(runs);
  }

  private maxMs(effect: string): number {
    if (UNLIMITED.has(effect)) return Infinity;
    const h = this.d.settings().effectMaxHours ?? DEFAULT_MAX_HOURS;
    return h > 0 ? h * 3_600_000 : Infinity;
  }

  // ---- run watch: max duration, timed progress/end, sync polling ----

  private scheduleWatch(run: Run): void {
    run.watch = this.d.clock.setTimeout(() => {
      run.watch = undefined;
      if (this.closed || !this.runs.has(run.state.runId)) return;
      this.watch(run);
      if (this.runs.has(run.state.runId)) this.scheduleWatch(run);
    }, WATCH_MS);
  }

  private watch(run: Run): void {
    const { runId, effect, params } = run.state;
    const age = this.d.clock.now() - run.startedAt;
    if (age >= this.maxMs(effect)) {
      log.info(`effect ${effect} reached its time limit`);
      this.d.effects.stop(runId);
      return;
    }
    const def = EFFECTS[effect];
    if (def?.durationMs) {
      const dur = def.durationMs(params);
      const progress = Math.round(clamp01(age / dur) * 100) / 100;
      if (age >= dur) {
        this.d.effects.stop(runId);
        return;
      }
      if (params.progress !== progress) this.d.effects.setParams(runId, { progress });
    }
    if (effect === 'sync') this.syncCheck(run);
  }

  // ---- per light ----

  private schedule(run: Run, task: Task, ms: number): void {
    if (task.timer !== undefined) this.d.clock.clearTimeout(task.timer);
    task.due = this.d.clock.now() + ms;
    task.timer = this.d.clock.setTimeout(() => {
      task.timer = undefined;
      if (!this.closed && !task.done && run.tasks.get(task.id) === task) this.tick(run, task);
    }, ms);
  }

  private tick(run: Run, task: Task): void {
    const l = this.d.lights.light(task.id);
    if (!l) {
      this.schedule(run, task, RETRY_MS);
      return;
    }
    if (!task.mode) {
      // WLED strips report their caps once the device answered; give them a moment.
      if (this.d.lights.driverId(task.id) === 'wled' && l.kind !== 'strip' && task.tries++ < WLED_WAIT_TRIES) {
        this.schedule(run, task, RETRY_MS);
        return;
      }
      this.init(run, task, l);
    }
    if (!l.available) {
      this.schedule(run, task, Math.max(RETRY_MS * 5, this.d.lights.intervalFor(task.id)));
      return;
    }
    switch (task.mode) {
      case 'native':
        void this.startNative(run, task);
        return;
      case 'steps':
        this.step(run, task, l, EFFECTS[run.state.effect]!);
        return;
      case 'sync':
        this.syncSmooth(run, task, l);
        return;
      default:
        task.done = true;
    }
  }

  private init(run: Run, task: Task, l: Light): void {
    const { effect } = run.state;
    const def = EFFECTS[effect];
    const isStrip = l.kind === 'strip';
    const wled = this.d.lights.driverId(task.id) === 'wled' && isStrip && Boolean(this.d.native);
    if (effect === 'native') task.mode = wled ? 'native' : 'skip';
    else if (def?.twin && wled && l.caps.effects?.includes(def.twin)) task.mode = 'native';
    else if (def) task.mode = 'steps';
    else if (effect === 'sync') task.mode = 'sync';
    else task.mode = 'skip';
    if (l.kind === 'onoff') task.mode = 'skip';
    const stored = this.d.storedStops(task.id);
    const maxStops = l.caps.maxStops ?? 1;
    const stops = isStrip ? clamp(stored?.length ?? this.d.settings().stripStops[task.id] ?? 3, 1, maxStops) : 1;
    const dur = def?.durationMs?.(run.state.params);
    const now = this.d.clock.now();
    task.t0 = now;
    task.ctx = {
      index: task.index,
      count: run.state.lightIds.length,
      group: Math.max(0, task.group),
      groups: run.groups,
      start: {
        on: l.on,
        brightness: l.brightness,
        ...(l.hs ? { hs: l.hs } : {}),
        ...(l.kelvin !== undefined ? { kelvin: l.kelvin } : {}),
        ...(isStrip ? { stops: stored ?? l.stops ?? (l.hs ? [l.hs] : []) } : {}),
      },
      stops,
      rnd: rng(run.seed ^ hashSeed(task.id)),
      mem: {},
      p0: dur ? clamp01((now - run.startedAt) / dur) : 0,
    };
    if (def?.skipOff && !l.on) task.mode = 'skip';
  }

  private step(run: Run, task: Task, l: Light, def: EffectDef): void {
    const ctx = task.ctx!;
    const p = run.state.params;
    const gap = Math.ceil(Math.max(def.gapMs(p, ctx), def.floorMs, this.d.lights.intervalFor(task.id)));
    const now = this.d.clock.now();
    const dur = def.durationMs?.(p);
    const progress = dur ? clamp01((now + gap - run.startedAt) / dur) : 0;
    const s = def.step(p, ctx, now + gap - task.t0, progress);
    const cmd = this.command(l, ctx, s, s.transitionS ?? this.glide(task.id, gap, def.transitionFactor));
    if (cmd) this.send(cmd);
    if (dur && progress >= 1) task.done = true;
    else this.schedule(run, task, gap);
  }

  /** Transition (s) for a step gap: ratio × gap (the driver's transitionRatio, else 0.85; an effect's own smaller
   * factor wins), at least MIN_TRANSITION_S and never longer than the gap. */
  private glide(id: string, gapMs: number, factor = 1): number {
    const driver = this.d.lights.driverId(id);
    const ratio = (driver !== undefined ? this.d.settings().rateLimits.transitionRatio?.[driver] : undefined) ?? DEFAULT_TRANSITION_RATIO;
    const gap = gapMs / 1000;
    return Math.min(gap, Math.max(MIN_TRANSITION_S, gap * Math.min(factor, ratio)));
  }

  /** A step → a driver command for this light's capabilities (null when there is nothing it can show). */
  private command(l: Light, ctx: LightCtx, s: Step, transition: number): DriverCommand | null {
    const t = Math.round(Math.max(0, transition) * 100) / 100;
    if (s.off) return { lightId: l.id, on: false, transition: t };
    const cmd: DriverCommand = { lightId: l.id, transition: t };
    const colours = s.colours;
    if (colours?.length) {
      if (l.kind === 'strip') cmd.stops = Array.from({ length: ctx.stops }, (_, k) => colours[k % colours.length]!.hs);
      else if (l.caps.colour) cmd.hs = colours[0]!.hs;
      else if (l.caps.white && colours[0]!.kelvin !== undefined) {
        cmd.kelvin = clamp(colours[0]!.kelvin, l.minKelvin ?? 2000, l.maxKelvin ?? 6500);
      }
    }
    if (s.brightness !== undefined && l.caps.brightness) cmd.brightness = Math.round(clamp01(s.brightness) * 1000) / 1000;
    return cmd.hs || cmd.kelvin !== undefined || cmd.stops || cmd.brightness !== undefined ? cmd : null;
  }

  private send(cmd: DriverCommand): void {
    if (this.d.lights.driverId(cmd.lightId) === 'wled') this.d.limiter.submit(cmd);
    else this.gate.submit(cmd);
  }

  private async startNative(run: Run, task: Task): Promise<void> {
    const { effect, params: p } = run.state;
    const l = this.d.lights.light(task.id);
    if (!l || !this.d.native) return;
    const fx: NativeEffect =
      effect === 'native'
        ? {
            fx: String(p.fx ?? ''),
            sx: clamp(num(p.speed, 128), 0, 255),
            ix: clamp(num(p.intensity, 128), 0, 255),
            ...(typeof p.palette === 'string' && p.palette ? { pal: p.palette } : {}),
          }
        : { fx: EFFECTS[effect]!.twin!, sx: Math.round(clamp01(num(p.speed, 0.5)) * 255), ix: Math.round(clamp01(num(p.intensity, 0.5)) * 255) };
    if (!l.on) this.d.limiter.submit({ lightId: task.id, on: true });
    try {
      await this.d.native(task.id, fx);
    } catch (err) {
      log.warn(`native effect on ${task.id} failed: ${(err as Error).message}`);
      this.d.toast?.(`${l.name}: ${(err as Error).message}`);
    }
  }

  // ---- sync ----

  /** change / interval: (re)apply the source palette when it changed or the interval is due. */
  private syncCheck(run: Run): void {
    if (this.closed || run.state.effect !== 'sync') return;
    const p = run.state.params;
    const sourceId = String(p.sourceId ?? '');
    const pal = this.d.sources.palette(sourceId);
    if (!pal) return;
    if (p.pauseWhenPaused !== false && this.d.sources.paused(sourceId)) return;
    const o = syncOptions(p);
    run.sync.colours = pal.colours.map((c) => transform(c, o));
    const method = p.method === 'interval' || p.method === 'smooth' ? p.method : 'change';
    if (method === 'smooth') return; // the light timers glide through run.sync.colours
    const key = `${pal.key}|${JSON.stringify(o)}`;
    const now = this.d.clock.now();
    if (method === 'change') {
      if (key === run.sync.key) return;
    } else {
      const every = clamp(num(p.everyS, 8), 2, 30) * 1000;
      if (now - run.sync.last < every) return;
      // Same colours again: move them one light along so the room changes.
      if (key === run.sync.key) run.sync.shift++;
    }
    run.sync.key = key;
    run.sync.last = now;
    const transition = clamp(num(p.transitionS, 2), 0.5, 5);
    for (const task of run.tasks.values()) {
      const l = this.d.lights.light(task.id);
      if (!l?.available || task.done) continue;
      if (!task.mode) this.init(run, task, l);
      if (task.mode !== 'sync') continue;
      const ctx = task.ctx!;
      const colours = Array.from({ length: ctx.stops }, (_, k) => assign(run.sync.colours!, task.index, k, run.sync.shift));
      const cmd = this.command(l, ctx, { colours, brightness: colours[0]!.brightness }, transition);
      if (cmd) this.send(cmd);
    }
  }

  /** smooth: each light glides along the palette, one colour per everyS seconds. */
  private syncSmooth(run: Run, task: Task, l: Light): void {
    const p = run.state.params;
    if (p.method !== 'smooth') return; // change/interval are driven by syncCheck
    const gap = Math.ceil(Math.max(SYNC_FLOOR_MS, this.d.lights.intervalFor(task.id), (clamp(num(p.everyS, 8), 2, 30) * 1000) / 4));
    const sourceId = String(p.sourceId ?? '');
    const held = p.pauseWhenPaused !== false && this.d.sources.paused(sourceId);
    if (!held) this.syncCheck(run);
    const colours = run.sync.colours;
    if (colours?.length && !held) {
      const stepMs = clamp(num(p.everyS, 8), 2, 30) * 1000;
      const ctx = task.ctx!;
      const pos = (this.d.clock.now() + gap - task.t0) / stepMs + task.index;
      const cs: Colour[] = [];
      let b = 0;
      for (let k = 0; k < ctx.stops; k++) {
        const c = between(colours, pos + k);
        cs.push(c);
        if (k === 0) b = c.brightness;
      }
      const cmd = this.command(l, ctx, { colours: cs, brightness: b }, this.glide(task.id, gap));
      if (cmd) this.send(cmd);
    }
    this.schedule(run, task, gap);
  }
}
