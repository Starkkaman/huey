// Wire types for /api/ws, as written in docs/PROTOCOL.md (the contract between web/ and server/).
export type Sun = 'day' | 'night';
export interface Room { id: string; name: string; order: number; hidden: boolean; lightIds: string[] }
export interface Caps {
  colour: boolean; white: boolean; brightness: boolean;
  maxStops?: number; effects?: string[]; palettes?: string[];
}
export interface Light {
  id: string; name: string; roomId: string; driver: string;
  kind: 'bulb' | 'strip' | 'onoff';
  icon: string;
  available: boolean; on: boolean;
  brightness: number; // 0..1
  mode: 'colour' | 'white' | 'onoff';
  hs?: [number, number]; // hue 0..360, sat 0..1
  kelvin?: number; minKelvin?: number; maxKelvin?: number;
  caps: Caps;
  stops?: [number, number][];
  members?: string[];
}
export type LightPatch = Partial<Light> & { id: string };
export interface Scene { id: string; name: string; colours: string[] }
export interface ColourSource { id: string; name: string; kind: 'sensor' | 'artwork'; entityId: string }
export type Params = Record<string, number | string | boolean>;
export interface EffectState { runId: string; effect: string; lightIds: string[]; params: Params; native?: boolean }
export type Settings = Record<string, unknown>;
export interface Snapshot { rooms: Room[]; lights: Light[]; scenes: Scene[]; sources: ColourSource[]; sun: Sun; effects: EffectState[] }

export type ServerMessage =
  | { type: 'hello'; version: string; settings?: Settings; wizardDone?: boolean }
  | ({ type: 'snapshot' } & Snapshot)
  | { type: 'lights'; lights: LightPatch[] }
  | { type: 'effects'; effects: EffectState[] }
  | { type: 'settings'; settings: Settings }
  | { type: 'toast'; text: string; kind: 'info' | 'error' }
  | { type: 'result'; id: number; ok: boolean; error?: string };

export interface SetItem { lightId: string; hs?: [number, number]; kelvin?: number; brightness?: number; stops?: [number, number][] }
export type ClientMessage =
  | { type: 'setMany'; items: SetItem[]; transition?: number }
  | { type: 'power'; lightIds: string[]; on: boolean }
  | { type: 'stops'; lightId: string; stops: [number, number][] }
  | { type: 'effectStart'; effect: string; lightIds: string[]; params: Params }
  | { type: 'effectStop'; runId: string }
  | { type: 'effectParams'; runId: string; params: Params }
  | { type: 'scene'; sceneId: string }
  | { type: 'sceneSave'; name: string; lightIds?: string[] }
  | { type: 'settings'; patch: Settings }
  | { type: 'wizardDone' };
