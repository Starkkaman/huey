// Live model: HA registries + states → internal model (model.ts) → wire view (protocol.ts), kept up to date.
// Emits 'structure' when rooms, the light list, scenes or day/night change (clients need a new snapshot) and
// 'patches' (LightPatch[]) when only light fields changed.
import { EventEmitter } from 'node:events';
import { hsToHex, kelvinToHex } from './colour.js';
import type { Driver, DriverContext } from './drivers/types.js';
import type { DriverRegistry } from './drivers/registry.js';
import type { HaState } from './ha-types.js';
import { log } from './log.js';
import { buildModel, type Light as ModelLight, type Model, type RegistrySnapshot } from './model.js';
import type { EffectState, Hs, Light, LightCaps, LightKind, LightMode, LightPatch, Room, Scene, Settings, Snapshot } from './protocol.js';

const COLOUR_MODES = new Set(['hs', 'xy', 'rgb', 'rgbw', 'rgbww']);

/** Last seen on-state values, so an off light still shows its last colour and brightness. */
interface Remembered {
  mode?: LightMode;
  hs?: Hs;
  kelvin?: number;
  brightness?: number;
}

const ICON_WORDS: [RegExp, string][] = [
  [/strip|led|tape/i, 'strip'],
  [/ceiling|pendant|chandelier/i, 'ceiling'],
  [/floor|standing/i, 'floor'],
  [/bedside|nightstand|night light/i, 'bedside'],
  [/sconce|wall/i, 'sconce'],
  [/spot|downlight/i, 'spot'],
  [/lamp|lantern/i, 'lamp'],
];

/** Fixture icon guess from the name (keys: lamp, floor, ceiling, sconce, bedside, spot, strip, bulb). */
export function guessIcon(name: string, kind: LightKind): string {
  if (kind === 'strip') return 'strip';
  for (const [re, icon] of ICON_WORDS) if (re.test(name)) return icon;
  return 'bulb';
}

export function wireKind(caps: LightCaps): LightKind {
  if (caps.maxStops !== undefined && caps.maxStops >= 1) return 'strip';
  if (!caps.colour && !caps.white && !caps.brightness) return 'onoff';
  return 'bulb';
}

/** Map one model light to the wire Light. Updates `mem` with the light's on-state values. */
export function toWireLight(
  l: ModelLight,
  driver: string,
  caps: LightCaps,
  settings: Settings,
  stops: Hs[] | undefined,
  mem: Remembered,
): Light {
  const kind = wireKind(caps);
  if (l.on) {
    if (kind === 'onoff') mem.mode = 'onoff';
    else if (l.colorMode && COLOUR_MODES.has(l.colorMode)) mem.mode = 'colour';
    else if (l.colorMode) mem.mode = 'white';
    if (mem.mode === 'colour' && l.hs) mem.hs = [l.hs[0], l.hs[1] / 100];
    if (mem.mode === 'white' && l.kelvin !== null) mem.kelvin = l.kelvin;
    if (l.brightness !== null) mem.brightness = l.brightness / 255;
  }
  const mode: LightMode = kind === 'onoff' ? 'onoff' : (mem.mode ?? (caps.colour ? 'colour' : 'white'));
  const out: Light = {
    id: l.id,
    name: l.name,
    roomId: l.roomId,
    driver,
    kind,
    icon: settings.lightIcons[l.id] ?? guessIcon(l.name, kind),
    available: l.available,
    on: l.on,
    brightness: kind === 'onoff' ? 1 : (mem.brightness ?? 1),
    mode,
    caps,
  };
  if (mode === 'colour' && mem.hs) out.hs = mem.hs;
  if (mode === 'white' && mem.kelvin !== undefined) out.kelvin = mem.kelvin;
  if (l.capabilities.minKelvin !== undefined) out.minKelvin = l.capabilities.minKelvin;
  if (l.capabilities.maxKelvin !== undefined) out.maxKelvin = l.capabilities.maxKelvin;
  if (kind === 'strip' && stops?.length) out.stops = stops.slice(0, caps.maxStops);
  if (l.members) out.members = [...l.members];
  return out;
}

export function toWireRooms(model: Model, settings: Settings): Room[] {
  const rank = (id: string, i: number) => {
    const at = settings.roomOrder.indexOf(id);
    return at >= 0 ? at : settings.roomOrder.length + i;
  };
  return model.rooms
    .map((r, i) => ({ r, k: rank(r.id, i) }))
    .sort((a, b) => a.k - b.k)
    .map(({ r }, order) => ({ id: r.id, name: r.name, order, hidden: settings.hiddenRooms.includes(r.id), lightIds: [...r.lights] }));
}

/** Scene colours = current colours of its member lights that are on (hs, else white), deduplicated. */
export function toWireScenes(model: Model, lights: Map<string, Light>): Scene[] {
  return model.scenes.map((s) => {
    const colours: string[] = [];
    for (const id of s.members) {
      const l = lights.get(id);
      if (!l?.on) continue;
      const c = l.mode === 'colour' && l.hs ? hsToHex(l.hs[0], l.hs[1]) : l.mode === 'white' && l.kelvin ? kelvinToHex(l.kelvin) : null;
      if (c && !colours.includes(c)) colours.push(c);
    }
    return { id: s.id, name: s.name, colours };
  });
}

/** Changed fields between two wire lights (removed optional fields become null); null when equal. */
export function diffLight(prev: Light, next: Light): LightPatch | null {
  const patch: Record<string, unknown> = { id: next.id };
  let changed = false;
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]) as Set<keyof Light>;
  for (const k of keys) {
    if (k === 'id') continue;
    const a = prev[k];
    const b = next[k];
    if (JSON.stringify(a) === JSON.stringify(b)) continue;
    patch[k] = b === undefined ? null : b;
    changed = true;
  }
  return changed ? (patch as LightPatch) : null;
}

export interface LiveDeps {
  drivers: DriverRegistry;
  ctx: () => DriverContext;
  settings: () => Settings;
  stops: () => Record<string, Hs[]>;
}

export class Live extends EventEmitter {
  private registry: RegistrySnapshot | null = null;
  private states = new Map<string, HaState>();
  private model: Model | null = null;
  private byId = new Map<string, ModelLight>();
  private ownerOf = new Map<string, Driver>();
  private wire = new Map<string, Light>();
  private memory = new Map<string, Remembered>();
  private rooms: Room[] = [];
  private scenes: Scene[] = [];
  private sun: 'day' | 'night' = 'day';
  private structureKey = '';

  constructor(private deps: LiveDeps) {
    super();
  }

  get ready(): boolean {
    return this.model !== null;
  }

  setRegistry(reg: RegistrySnapshot) {
    this.registry = reg;
    this.rebuild();
  }

  /** New state map from the HA client; only light/scene/sun changes trigger a rebuild. */
  setStates(states: Map<string, HaState>, changed: string[]) {
    this.states = states;
    if (changed.some((id) => id.startsWith('light.') || id.startsWith('scene.') || id === 'sun.sun')) this.rebuild();
  }

  /** Settings or stored stops changed. */
  refresh() {
    this.rebuild();
  }

  modelLight(id: string): ModelLight | undefined {
    return this.byId.get(id);
  }

  light(id: string): Light | undefined {
    return this.wire.get(id);
  }

  driverFor(id: string): Driver | undefined {
    return this.ownerOf.get(id);
  }

  hasScene(id: string): boolean {
    return Boolean(this.model?.scenes.some((s) => s.id === id));
  }

  sceneMembers(id: string): string[] {
    return this.model?.scenes.find((s) => s.id === id)?.members ?? [];
  }

  lightIds(): string[] {
    return [...this.wire.keys()];
  }

  snapshot(effects: EffectState[]): Snapshot {
    return {
      rooms: structuredClone(this.rooms),
      lights: [...this.wire.values()].map((l) => structuredClone(l)),
      // Scene colours follow the member lights' current colours at snapshot time.
      scenes: this.model ? toWireScenes(this.model, this.wire) : structuredClone(this.scenes),
      sources: [],
      sun: this.sun,
      effects,
    };
  }

  private rebuild() {
    if (!this.registry) return;
    const model = buildModel(this.registry, this.states);
    const settings = this.deps.settings();
    const stops = this.deps.stops();
    this.model = model;
    this.byId = new Map(model.lights.map((l) => [l.id, l]));
    const ctx = this.deps.ctx();
    const owner = new Map<string, Driver>();
    for (const l of model.lights) {
      const d = this.deps.drivers.resolve(l, ctx);
      if (d) owner.set(l.id, d);
    }
    this.ownerOf = owner;

    const next = new Map<string, Light>();
    for (const l of model.lights) {
      const d = owner.get(l.id);
      let caps: LightCaps;
      try {
        caps = d ? d.caps(l, ctx) : { colour: false, white: false, brightness: false };
      } catch (err) {
        log.warn(`driver ${d?.id}: caps failed for ${l.id}: ${(err as Error).message}`);
        caps = { colour: false, white: false, brightness: false };
      }
      let mem = this.memory.get(l.id);
      if (!mem) this.memory.set(l.id, (mem = {}));
      next.set(l.id, toWireLight(l, d?.id ?? 'none', caps, settings, stops[l.id], mem));
    }
    this.rooms = toWireRooms(model, settings);
    this.scenes = toWireScenes(model, next);
    const sunState = model.sun?.state;
    this.sun = sunState === 'below_horizon' ? 'night' : 'day';

    const key = JSON.stringify({
      rooms: this.rooms,
      lights: [...next.keys()],
      scenes: model.scenes.map((s) => [s.id, s.name]),
      sun: this.sun,
    });
    const prev = this.wire;
    this.wire = next;
    if (key !== this.structureKey) {
      this.structureKey = key;
      this.emit('structure');
      return;
    }
    const patches: LightPatch[] = [];
    for (const [id, l] of next) {
      const before = prev.get(id);
      const p = before ? diffLight(before, l) : null;
      if (p) patches.push(p);
    }
    if (patches.length) this.emit('patches', patches);
  }
}
