// Build the internal model (HA facts: rooms, lights, scenes, sun) from registries + states.
// The wire view sent to browsers (docs/PROTOCOL.md) is projected from this in live.ts.
import type { HaArea, HaConfigEntry, HaDevice, HaEntity, HaState } from './ha-types.js';

/** HA-level kind. Strips are decided by drivers (see live.ts), not here. */
export type LightKind = 'bulb' | 'group' | 'onoff';

export interface Capabilities {
  /** Full colour (hs / xy / rgb / rgbw / rgbww). */
  color: boolean;
  colorTemp: boolean;
  brightness: boolean;
  minKelvin?: number;
  maxKelvin?: number;
}

export interface Light {
  id: string;
  name: string;
  /** Entity area, else the device's area. */
  areaId: string | null;
  /** areaId when that area exists, else OTHER_ROOM_ID. */
  roomId: string;
  deviceId: string | null;
  platform: string;
  configEntryId: string | null;
  kind: LightKind;
  available: boolean;
  on: boolean;
  /** 0–255, null when off or unsupported. */
  brightness: number | null;
  /** HA units: hue 0..360, saturation 0..100. Null when off. */
  hs: [number, number] | null;
  kelvin: number | null;
  colorMode: string | null;
  capabilities: Capabilities;
  supportedFeatures: number;
  /** Group members (entity ids) for light groups. */
  members?: string[];
  /** host[:port] of a WLED device. */
  wledHost?: string;
  /** Entity registry unique_id (WLED: "<mac>" main light, "<mac>_<segment>" segment lights). */
  uniqueId?: string;
}

export interface Room {
  id: string;
  name: string;
  lights: string[];
}

export interface SceneInfo {
  id: string;
  name: string;
  /** Entities the scene sets (its entity_id attribute). */
  members: string[];
}

export interface Model {
  rooms: Room[];
  lights: Light[];
  scenes: SceneInfo[];
  sun: { state: string; nextSetting?: string; nextRising?: string } | null;
}

export interface RegistrySnapshot {
  areas: HaArea[];
  devices: HaDevice[];
  entities: HaEntity[];
  configEntries: HaConfigEntry[];
}

export const OTHER_ROOM_ID = '_other';
/** HA LightEntityFeature.TRANSITION */
export const FEATURE_TRANSITION = 32;
const COLOR_MODES = new Set(['hs', 'xy', 'rgb', 'rgbw', 'rgbww']);

function capabilitiesOf(attrs: Record<string, unknown>): Capabilities {
  const modes = Array.isArray(attrs.supported_color_modes) ? (attrs.supported_color_modes as string[]) : [];
  const caps: Capabilities = {
    color: modes.some((m) => COLOR_MODES.has(m)),
    colorTemp: modes.includes('color_temp'),
    brightness: modes.length > 0 && modes.some((m) => m !== 'onoff'),
  };
  if (caps.colorTemp) {
    if (typeof attrs.min_color_temp_kelvin === 'number') caps.minKelvin = attrs.min_color_temp_kelvin;
    if (typeof attrs.max_color_temp_kelvin === 'number') caps.maxKelvin = attrs.max_color_temp_kelvin;
  }
  return caps;
}

function isPair(v: unknown): v is [number, number] {
  return Array.isArray(v) && v.length === 2 && typeof v[0] === 'number' && typeof v[1] === 'number';
}

function hostFromUrl(url: string | null | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).host || undefined;
  } catch {
    return undefined;
  }
}

export function buildModel(reg: RegistrySnapshot, states: Map<string, HaState> | HaState[]): Model {
  const stateMap = states instanceof Map ? states : new Map(states.map((s) => [s.entity_id, s]));
  const devices = new Map(reg.devices.map((d) => [d.id, d]));
  const entries = new Map(reg.configEntries.map((e) => [e.entry_id, e]));
  const registered = new Map(reg.entities.map((e) => [e.entity_id, e]));
  const areaIds = new Set(reg.areas.map((a) => a.area_id));

  const lights: Light[] = [];
  for (const state of stateMap.values()) {
    if (!state.entity_id.startsWith('light.')) continue;
    const ent = registered.get(state.entity_id);
    if (ent?.disabled_by || ent?.hidden_by) continue;
    const device = ent?.device_id ? devices.get(ent.device_id) : undefined;
    const attrs = state.attributes;
    const platform = ent?.platform ?? 'unknown';
    const members = Array.isArray(attrs.entity_id) ? (attrs.entity_id as string[]) : undefined;
    const capabilities = capabilitiesOf(attrs);
    const onoffOnly = !capabilities.color && !capabilities.colorTemp && !capabilities.brightness;
    const kind: LightKind = members ? 'group' : onoffOnly ? 'onoff' : 'bulb';
    const on = state.state === 'on';
    const hs = isPair(attrs.hs_color) ? attrs.hs_color : null;
    const areaId = ent?.area_id ?? device?.area_id ?? null;
    const light: Light = {
      id: state.entity_id,
      name: ent?.name ?? (typeof attrs.friendly_name === 'string' ? attrs.friendly_name : null) ?? ent?.original_name ?? state.entity_id,
      areaId,
      roomId: areaId && areaIds.has(areaId) ? areaId : OTHER_ROOM_ID,
      deviceId: device?.id ?? null,
      platform,
      configEntryId: ent?.config_entry_id ?? null,
      kind,
      available: state.state !== 'unavailable' && state.state !== 'unknown',
      on,
      brightness: on && typeof attrs.brightness === 'number' ? attrs.brightness : null,
      hs: on ? hs : null,
      kelvin: on && typeof attrs.color_temp_kelvin === 'number' ? attrs.color_temp_kelvin : null,
      colorMode: typeof attrs.color_mode === 'string' ? attrs.color_mode : null,
      capabilities,
      supportedFeatures: typeof attrs.supported_features === 'number' ? attrs.supported_features : 0,
    };
    if (members) light.members = members;
    if (ent?.unique_id) light.uniqueId = ent.unique_id;
    if (platform === 'wled') {
      const entry = ent?.config_entry_id ? entries.get(ent.config_entry_id) : undefined;
      const host = hostFromUrl(device?.configuration_url) ?? (typeof entry?.data?.host === 'string' ? entry.data.host : undefined);
      if (host) Object.assign(light, { wledHost: host });
    }
    lights.push(light);
  }
  lights.sort((a, b) => a.name.localeCompare(b.name));

  const rooms: Room[] = reg.areas.map((a) => ({ id: a.area_id, name: a.name, lights: [] }));
  const roomById = new Map(rooms.map((r) => [r.id, r]));
  const other: Room = { id: OTHER_ROOM_ID, name: 'Other', lights: [] };
  for (const l of lights) (roomById.get(l.roomId) ?? other).lights.push(l.id);
  if (other.lights.length) rooms.push(other);

  const sunState = stateMap.get('sun.sun');
  const sun = sunState
    ? {
        state: sunState.state,
        ...(typeof sunState.attributes.next_setting === 'string' ? { nextSetting: sunState.attributes.next_setting } : {}),
        ...(typeof sunState.attributes.next_rising === 'string' ? { nextRising: sunState.attributes.next_rising } : {}),
      }
    : null;

  const scenes: SceneInfo[] = [];
  for (const state of stateMap.values()) {
    if (!state.entity_id.startsWith('scene.')) continue;
    const ent = registered.get(state.entity_id);
    if (ent?.disabled_by || ent?.hidden_by) continue;
    const attrs = state.attributes;
    scenes.push({
      id: state.entity_id,
      name: ent?.name ?? (typeof attrs.friendly_name === 'string' ? attrs.friendly_name : null) ?? state.entity_id,
      members: Array.isArray(attrs.entity_id) ? (attrs.entity_id as unknown[]).filter((x): x is string => typeof x === 'string') : [],
    });
  }
  scenes.sort((a, b) => a.name.localeCompare(b.name));

  return { rooms: rooms.filter((r) => r.lights.length > 0), lights, scenes, sun };
}
