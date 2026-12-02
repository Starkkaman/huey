// Settings defaults and validation of client patches (`settings` message) and of the stored file.
import type { Hs, Palette, Settings, SourceSetting, Theme } from './protocol.js';

export const DEFAULT_MIN_INTERVAL_MS = 400;
export const MIN_INTERVAL_FLOOR_MS = 50;
export const MIN_INTERVAL_CEIL_MS = 10_000;
/** Most stops a strip gradient has (since 0.1.6; 4–5 stop gradients were removed). */
export const MAX_STOPS = 3;
export const TRANSITION_RATIO_MIN = 0.1;
export const TRANSITION_RATIO_MAX = 1;

export function defaultSettings(): Settings {
  return {
    theme: 'auto',
    glow: true,
    icons: false,
    lightIcons: {},
    hiddenLights: [],
    roomOrder: [],
    hiddenRooms: [],
    rateLimits: { drivers: {}, lights: {} },
    wizardDone: false,
    stripStops: {},
    palettes: [],
    sources: {},
    effectMaxHours: 6,
  };
}

export class SettingsError extends Error {}

const THEMES: Theme[] = ['auto', 'day', 'night'];
const HEX = /^#[0-9a-f]{6}$/i;
const ICON = /^[a-z][a-z0-9-]{0,31}$/;
const ENTITY = /^[a-z_]+\.[a-z0-9_]+$/;

function sourceSetting(x: unknown): SourceSetting {
  if (!isObj(x)) throw new SettingsError('a source setting must be { name?, pinned?, hidden?, player? }');
  const out: SourceSetting = {};
  for (const [k, v] of Object.entries(x)) {
    if (k === 'name') {
      if (typeof v !== 'string') throw new SettingsError('source name must be a string');
      if (v.trim()) out.name = v.trim().slice(0, 80);
    } else if (k === 'pinned' || k === 'hidden') {
      if (typeof v !== 'boolean') throw new SettingsError(`source ${k} must be true or false`);
      out[k] = v;
    } else if (k === 'player') {
      if (typeof v !== 'string' || !/^media_player\.[a-z0-9_]+$/.test(v)) throw new SettingsError('source player must be a media_player entity id');
      out.player = v;
    } else throw new SettingsError(`unknown source setting ${k}`);
  }
  return out;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function strList(key: string, v: unknown): string[] {
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) throw new SettingsError(`${key} must be a list of strings`);
  return [...new Set(v as string[])];
}

/** Merge a record patch: values replace entries, null deletes one. */
function mergeRecord<T>(key: string, base: Record<string, T>, v: unknown, check: (x: unknown) => T): Record<string, T> {
  if (!isObj(v)) throw new SettingsError(`${key} must be an object`);
  const out = { ...base };
  for (const [k, x] of Object.entries(v)) {
    if (x === null) delete out[k];
    else out[k] = check(x);
  }
  return out;
}

function interval(key: string) {
  return (x: unknown): number => {
    if (typeof x !== 'number' || !Number.isFinite(x)) throw new SettingsError(`${key} values must be numbers (ms)`);
    return Math.round(Math.min(MIN_INTERVAL_CEIL_MS, Math.max(MIN_INTERVAL_FLOOR_MS, x)));
  };
}

function ratio(x: unknown): number {
  if (typeof x !== 'number' || !Number.isFinite(x)) throw new SettingsError('rateLimits.transitionRatio values must be numbers');
  return Math.min(TRANSITION_RATIO_MAX, Math.max(TRANSITION_RATIO_MIN, x));
}

function palettes(v: unknown): Palette[] {
  if (!Array.isArray(v) || v.length > 100) throw new SettingsError('palettes must be a list (max 100)');
  return v.map((p) => {
    if (!isObj(p) || typeof p.name !== 'string' || !Array.isArray(p.colours)) throw new SettingsError('palette must be { name, colours }');
    const colours = p.colours;
    if (colours.length > 16 || !colours.every((c) => typeof c === 'string' && HEX.test(c)))
      throw new SettingsError('palette colours must be up to 16 #rrggbb strings');
    return { name: p.name.slice(0, 80), colours: colours as string[] };
  });
}

/**
 * Apply a client patch to settings. Scalars and lists replace; maps (lightIcons, stripStops, rateLimits.drivers,
 * rateLimits.lights, rateLimits.transitionRatio) merge per key, a null value removes the key. Unknown keys or bad values throw SettingsError.
 */
export function applySettingsPatch(base: Settings, patch: unknown): Settings {
  if (!isObj(patch)) throw new SettingsError('patch must be an object');
  const next: Settings = structuredClone(base);
  for (const [key, v] of Object.entries(patch)) {
    switch (key) {
      case 'theme':
        if (!THEMES.includes(v as Theme)) throw new SettingsError('theme must be auto, day or night');
        next.theme = v as Theme;
        break;
      case 'glow':
      case 'icons':
      case 'wizardDone':
        if (typeof v !== 'boolean') throw new SettingsError(`${key} must be true or false`);
        next[key] = v;
        break;
      case 'lightIcons':
        next.lightIcons = mergeRecord(key, next.lightIcons, v, (x) => {
          if (typeof x !== 'string' || !ICON.test(x)) throw new SettingsError('icon keys are short lowercase words');
          return x;
        });
        break;
      case 'hiddenLights':
      case 'roomOrder':
      case 'hiddenRooms':
        next[key] = strList(key, v);
        break;
      case 'rateLimits':
        if (!isObj(v)) throw new SettingsError('rateLimits must be { drivers?, lights?, transitionRatio? }');
        for (const k of Object.keys(v)) if (k !== 'drivers' && k !== 'lights' && k !== 'transitionRatio') throw new SettingsError(`unknown rateLimits key ${k}`);
        if (v.drivers !== undefined) next.rateLimits.drivers = mergeRecord('rateLimits.drivers', next.rateLimits.drivers, v.drivers, interval(key));
        if (v.lights !== undefined) next.rateLimits.lights = mergeRecord('rateLimits.lights', next.rateLimits.lights, v.lights, interval(key));
        if (v.transitionRatio !== undefined) {
          const r = mergeRecord('rateLimits.transitionRatio', next.rateLimits.transitionRatio ?? {}, v.transitionRatio, ratio);
          if (Object.keys(r).length) next.rateLimits.transitionRatio = r;
          else delete next.rateLimits.transitionRatio;
        }
        break;
      case 'stripStops':
        next.stripStops = mergeRecord(key, next.stripStops, v, (x) => {
          if (typeof x !== 'number' || !Number.isInteger(x) || x < 1 || x > MAX_STOPS) throw new SettingsError(`stop counts are 1..${MAX_STOPS}`);
          return x;
        });
        break;
      case 'palettes':
        next.palettes = palettes(v);
        break;
      case 'sources':
        if (isObj(v)) for (const k of Object.keys(v)) if (!ENTITY.test(k)) throw new SettingsError('sources keys are entity ids');
        next.sources = mergeRecord(key, next.sources, v, sourceSetting);
        break;
      case 'effectMaxHours':
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 48) throw new SettingsError('effectMaxHours must be 0..48 (0 = never)');
        next.effectMaxHours = v;
        break;
      default:
        throw new SettingsError(`unknown setting ${key}`);
    }
  }
  return next;
}

/** Settings read from disk: keep every valid key, drop the rest (never throws). */
export function loadSettings(raw: unknown): Settings {
  let s = defaultSettings();
  if (!isObj(raw)) return s;
  for (const [k, v] of Object.entries(raw)) {
    try {
      // Stop counts saved before 0.1.6 could be 4–5: they count as the most there is now.
      const val = k === 'stripStops' && isObj(v) ? Object.fromEntries(Object.entries(v).map(([id, n]) => [id, typeof n === 'number' && n > MAX_STOPS ? MAX_STOPS : n])) : v;
      s = applySettingsPatch(s, { [k]: val });
    } catch {
      /* drop invalid stored value */
    }
  }
  return s;
}

/** Validate an hs pair from the client: hue wraps to 0..360, saturation clamps to 0..1. */
export function parseHs(v: unknown): Hs | undefined {
  if (!Array.isArray(v) || v.length !== 2) return undefined;
  const [h, s] = v as unknown[];
  if (typeof h !== 'number' || typeof s !== 'number' || !Number.isFinite(h) || !Number.isFinite(s)) return undefined;
  return [((h % 360) + 360) % 360, Math.min(1, Math.max(0, s))];
}
