// Browser ⇄ server wire types for /api/ws (docs/PROTOCOL.md). Type-only: safe to `import type` from the web app.

/** [hue 0..360, saturation 0..1] */
export type Hs = [number, number];

export interface Room {
  id: string;
  name: string;
  order: number;
  hidden: boolean;
  lightIds: string[];
}

export interface LightCaps {
  colour: boolean;
  white: boolean;
  brightness: boolean;
  /** Set by drivers that can show gradients; makes the light a strip. */
  maxStops?: number;
  effects?: string[];
  palettes?: string[];
}

export type LightKind = 'bulb' | 'strip' | 'onoff';
export type LightMode = 'colour' | 'white' | 'onoff';

export interface Light {
  id: string;
  name: string;
  roomId: string;
  driver: string;
  kind: LightKind;
  icon: string;
  available: boolean;
  on: boolean;
  /** 0..1 */
  brightness: number;
  mode: LightMode;
  hs?: Hs;
  kelvin?: number;
  minKelvin?: number;
  maxKelvin?: number;
  caps: LightCaps;
  stops?: Hs[];
  members?: string[];
}

/** id + changed fields. A field set to null was removed (e.g. hs after switching to white). */
export type LightPatch = { id: string } & { [K in Exclude<keyof Light, 'id'>]?: Light[K] | null };

export interface Scene {
  id: string;
  name: string;
  /** CSS hex colours of the scene's member lights (current colours), may be empty. */
  colours: string[];
}

export interface ColourSource {
  id: string;
  name: string;
  kind: 'sensor' | 'artwork';
  entityId: string;
}

export type EffectParams = Record<string, number | string | boolean>;

export interface EffectState {
  runId: string;
  effect: string;
  lightIds: string[];
  params: EffectParams;
  native?: boolean;
}

export type Theme = 'auto' | 'day' | 'night';

/** User tweaks of one colour source, by entity id (settings `sources`). */
export interface SourceSetting {
  /** Shown instead of the entity's name. */
  name?: string;
  /** Always listed (even when Huey does not detect colours on it), and listed first. */
  pinned?: boolean;
  /** Not listed. */
  hidden?: boolean;
  /** media_player whose pause holds a sync from this source (artwork sources use their own player). */
  player?: string;
}

export interface Palette {
  name: string;
  colours: string[];
}

export interface Settings {
  theme: Theme;
  glow: boolean;
  /** Show fixture icons on room cards. */
  icons: boolean;
  /** Fixture icon per light id (overrides the guess). */
  lightIcons: Record<string, string>;
  hiddenLights: string[];
  roomOrder: string[];
  hiddenRooms: string[];
  /** Minimum interval in ms between commands, per driver id and per light id (light wins). transitionRatio: share
   * of an effect step's gap its transition takes, per driver id (0.1..1, default 0.85). */
  rateLimits: { drivers: Record<string, number>; lights: Record<string, number>; transitionRatio?: Record<string, number> };
  wizardDone: boolean;
  /** Strip stop count (1..5) per light id. */
  stripStops: Record<string, number>;
  palettes: Palette[];
  /** Colour sources: pin, rename, hide, or link a media player (per entity id). */
  sources: Record<string, SourceSetting>;
  /** Effects other than drift and sync stop after this many hours (0 = never). */
  effectMaxHours: number;
}

/** One user driver file (docs/DRIVERS.md). ok = loaded; error = load error or the last runtime error. */
export interface DriverStatus {
  id: string;
  file: string;
  ok: boolean;
  error?: string;
  /** Lights this driver owns now. */
  lights: string[];
}

export interface Snapshot {
  rooms: Room[];
  lights: Light[];
  scenes: Scene[];
  sources: ColourSource[];
  sun: 'day' | 'night';
  effects: EffectState[];
}

export type ServerMessage =
  | { type: 'hello'; version: string; settings: Settings; wizardDone: boolean; drivers: DriverStatus[] }
  | { type: 'ha'; connected: boolean }
  | ({ type: 'snapshot' } & Snapshot)
  | { type: 'lights'; lights: LightPatch[] }
  | { type: 'effects'; effects: EffectState[] }
  | { type: 'settings'; settings: Settings; drivers: DriverStatus[] }
  | { type: 'toast'; text: string; kind: 'info' | 'error' }
  | { type: 'result'; id: number | string; ok: boolean; error?: string; runId?: string };

export interface SetItem {
  lightId: string;
  hs?: Hs;
  kelvin?: number;
  brightness?: number;
  stops?: Hs[];
}

type WithId<T> = T & { id?: number | string };

export type ClientMessage = WithId<
  | { type: 'set'; lightIds: string[]; hs?: Hs; kelvin?: number; brightness?: number; transition?: number }
  | { type: 'setMany'; items: SetItem[]; transition?: number }
  | { type: 'power'; lightIds: string[]; on: boolean }
  | { type: 'stops'; lightId: string; stops: Hs[] }
  | { type: 'effectStart'; effect: string; lightIds: string[]; params?: EffectParams }
  | { type: 'effectStop'; runId: string }
  | { type: 'effectParams'; runId: string; params: EffectParams }
  | { type: 'scene'; sceneId: string }
  | { type: 'sceneSave'; name: string; lightIds?: string[] }
  | { type: 'settings'; patch: Partial<Settings> }
  | { type: 'wizardDone' }
  | { type: 'test'; lightId: string }
  | { type: 'driversReload' }
  | { type: 'ping' }
>;
