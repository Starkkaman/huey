// Build rooms and lights from HA registries + states.
import type { HaArea, HaConfigEntry, HaDevice, HaEntity, HaState } from './ha-types.js';

export type LightKind = 'bulb' | 'strip' | 'group';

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
  areaId: string | null;
  deviceId: string | null;
  platform: string;
  kind: LightKind;
  available: boolean;
  on: boolean;
  /** 0–255, null when off or unsupported. */
  brightness: number | null;
  hs: [number, number] | null;
  kelvin: number | null;
  colorMode: string | null;
  capabilities: Capabilities;
  /** Group members (entity ids) for light groups. */
  members?: string[];
  /** host[:port] of a WLED device. */
  wledHost?: string;
}

export interface Room {
  id: string;
  name: string;
  lights: string[];
}

export interface Model {
  rooms: Room[];
  lights: Light[];
  sun: { state: string; nextSetting?: string; nextRising?: string } | null;
}

export interface RegistrySnapshot {
  areas: HaArea[];
  devices: HaDevice[];
  entities: HaEntity[];
  configEntries: HaConfigEntry[];
}

export const OTHER_ROOM_ID = '_other';
const COLOR_MODES = new Set(['hs', 'xy', 'rgb', 'rgbw', 'rgbww']);

function capabilitiesOf(attrs: Record<string, unknown>): Capabilities {
  const modes = Array.isArray(attrs.supported_color_modes) ? (attrs.supported_color_modes as string[]) : [];
  const caps: Capabilities = {
    color: modes.some((m) => COLOR_MODES.has(m)),
    colorTemp: modes.includes('color_temp'),
    brightness: modes.some((m) => m !== 'onoff'),
  };
  if (caps.colorTemp) {
    if (typeof attrs.min_color_temp_kelvin === 'number') caps.minKelvin = attrs.min_color_temp_kelvin;
    if (typeof attrs.max_color_temp_kelvin === 'number') caps.maxKelvin = attrs.max_color_temp_kelvin;
  }
  return caps;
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

  const lights: Light[] = [];
  for (const state of stateMap.values()) {
    if (!state.entity_id.startsWith('light.')) continue;
    const ent = registered.get(state.entity_id);
    if (ent?.disabled_by || ent?.hidden_by) continue;
    const device = ent?.device_id ? devices.get(ent.device_id) : undefined;
    const attrs = state.attributes;
    const platform = ent?.platform ?? 'unknown';
    const members = Array.isArray(attrs.entity_id) ? (attrs.entity_id as string[]) : undefined;
    const kind: LightKind = platform === 'wled' ? 'strip' : members ? 'group' : 'bulb';
    const on = state.state === 'on';
    const hs = Array.isArray(attrs.hs_color) ? (attrs.hs_color as [number, number]) : null;
    const light: Light = {
      id: state.entity_id,
      name: ent?.name ?? (typeof attrs.friendly_name === 'string' ? attrs.friendly_name : null) ?? ent?.original_name ?? state.entity_id,
      areaId: ent?.area_id ?? device?.area_id ?? null,
      deviceId: device?.id ?? null,
      platform,
      kind,
      available: state.state !== 'unavailable' && state.state !== 'unknown',
      on,
      brightness: on && typeof attrs.brightness === 'number' ? attrs.brightness : null,
      hs: on ? hs : null,
      kelvin: on && typeof attrs.color_temp_kelvin === 'number' ? attrs.color_temp_kelvin : null,
      colorMode: typeof attrs.color_mode === 'string' ? attrs.color_mode : null,
      capabilities: capabilitiesOf(attrs),
    };
    if (members) light.members = members;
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
  for (const l of lights) (l.areaId ? (roomById.get(l.areaId) ?? other) : other).lights.push(l.id);
  if (other.lights.length) rooms.push(other);

  const sunState = stateMap.get('sun.sun');
  const sun = sunState
    ? {
        state: sunState.state,
        ...(typeof sunState.attributes.next_setting === 'string' ? { nextSetting: sunState.attributes.next_setting } : {}),
        ...(typeof sunState.attributes.next_rising === 'string' ? { nextRising: sunState.attributes.next_rising } : {}),
      }
    : null;

  return { rooms: rooms.filter((r) => r.lights.length > 0), lights, sun };
}
