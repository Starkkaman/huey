// The invented "Demo House": every name here is made up and generic.
// Shapes follow Home Assistant's websocket API (registries, states, config entries).

export interface HaState {
  entity_id: string;
  state: string;
  attributes: Record<string, unknown>;
  last_changed: string;
  last_updated: string;
  context: { id: string; parent_id: null; user_id: null };
}

export interface AreaEntry {
  area_id: string;
  name: string;
  icon: string | null;
  floor_id: string | null;
  aliases: string[];
  labels: string[];
  picture: string | null;
}

export interface DeviceEntry {
  id: string;
  name: string;
  name_by_user: string | null;
  manufacturer: string | null;
  model: string | null;
  area_id: string | null;
  config_entries: string[];
  configuration_url: string | null;
  identifiers: [string, string][];
  disabled_by: string | null;
  entry_type: string | null;
  via_device_id: string | null;
}

export interface EntityEntry {
  entity_id: string;
  id: string;
  name: string | null;
  original_name?: string | null;
  platform: string;
  device_id: string | null;
  area_id: string | null;
  config_entry_id: string | null;
  disabled_by: string | null;
  hidden_by: string | null;
  entity_category: string | null;
  icon: string | null;
  labels: string[];
  /** WLED: "<mac>" for the main light, "<mac>_<segment>" for segment lights. */
  unique_id?: string;
}

export interface ConfigEntry {
  entry_id: string;
  domain: string;
  title: string;
  source: string;
  state: string;
  disabled_by: string | null;
  /** Not part of HA's config_entries/get reply; kept so the fake can describe where the strip lives. */
  data?: Record<string, unknown>;
}

export interface DemoHouse {
  areas: AreaEntry[];
  devices: DeviceEntry[];
  entities: EntityEntry[];
  configEntries: ConfigEntry[];
  states: HaState[];
  /** Scene id → target light states (attributes subset + on/off). */
  scenes: Record<string, Record<string, { state: 'on' | 'off'; attributes?: Record<string, unknown> }>>;
}

const T0 = '2026-01-01T12:00:00.000000+00:00';

export function makeState(entity_id: string, state: string, attributes: Record<string, unknown>): HaState {
  return {
    entity_id,
    state,
    attributes,
    last_changed: T0,
    last_updated: T0,
    context: { id: `ctx_${entity_id.replace(/\W/g, '_')}`, parent_id: null, user_id: null },
  };
}

type LightKind = 'hs' | 'xy' | 'ct' | 'onoff' | 'brightness' | 'rgb';

interface LightSpec {
  id: string;
  name: string;
  area: string | null;
  kind: LightKind;
  on?: boolean;
  unavailable?: boolean;
  platform?: string;
  model?: string;
}

const LIGHTS: LightSpec[] = [
  { id: 'living_room_ceiling', name: 'Ceiling', area: 'living_room', kind: 'hs', on: true },
  { id: 'living_room_standing_lamp', name: 'Standing Lamp', area: 'living_room', kind: 'xy', on: true },
  { id: 'living_room_reading_lamp', name: 'Reading Lamp', area: 'living_room', kind: 'xy' },
  { id: 'kitchen_pendant_left', name: 'Pendant Left', area: 'kitchen', kind: 'hs', on: true },
  { id: 'kitchen_pendant_right', name: 'Pendant Right', area: 'kitchen', kind: 'hs', on: true },
  { id: 'kitchen_counter', name: 'Counter', area: 'kitchen', kind: 'ct', on: true },
  { id: 'bedroom_bedside_left', name: 'Bedside Left', area: 'bedroom', kind: 'xy' },
  { id: 'bedroom_bedside_right', name: 'Bedside Right', area: 'bedroom', kind: 'xy' },
  { id: 'bedroom_ceiling', name: 'Ceiling', area: 'bedroom', kind: 'onoff' },
  { id: 'studio_desk', name: 'Desk Lamp', area: 'studio', kind: 'hs', on: true },
  { id: 'studio_spot', name: 'Spot', area: 'studio', kind: 'hs', unavailable: true },
  { id: 'porch_lantern', name: 'Lantern', area: 'porch', kind: 'brightness' },
  { id: 'hallway_night_light', name: 'Night Light', area: null, kind: 'hs' },
];

function lightAttributes(spec: LightSpec, on: boolean): Record<string, unknown> {
  const friendly_name = spec.area ? `${areaName(spec.area)} ${spec.name}` : spec.name;
  const base: Record<string, unknown> = { friendly_name, supported_features: 40 };
  const off = { color_mode: null, brightness: null };
  switch (spec.kind) {
    case 'hs':
    case 'xy':
      return {
        ...base,
        supported_color_modes: ['color_temp', spec.kind],
        min_color_temp_kelvin: 2000,
        max_color_temp_kelvin: 6500,
        ...(on
          ? { color_mode: spec.kind, brightness: 180, hs_color: [30, 60], rgb_color: [255, 179, 102], xy_color: [0.5, 0.4] }
          : off),
      };
    case 'rgb':
      return {
        ...base,
        supported_color_modes: ['rgb'],
        ...(on ? { color_mode: 'rgb', brightness: 128, rgb_color: [255, 120, 40], hs_color: [24, 84] } : off),
      };
    case 'ct':
      return {
        ...base,
        supported_color_modes: ['color_temp'],
        min_color_temp_kelvin: 2700,
        max_color_temp_kelvin: 5000,
        ...(on ? { color_mode: 'color_temp', brightness: 220, color_temp_kelvin: 3000 } : off),
      };
    case 'brightness':
      return { ...base, supported_color_modes: ['brightness'], ...(on ? { color_mode: 'brightness', brightness: 100 } : off) };
    case 'onoff':
      return { friendly_name, supported_features: 0, supported_color_modes: ['onoff'], color_mode: on ? 'onoff' : null };
  }
}

const AREAS: [string, string, string][] = [
  ['living_room', 'Living Room', 'mdi:sofa'],
  ['kitchen', 'Kitchen', 'mdi:countertop'],
  ['bedroom', 'Bedroom', 'mdi:bed'],
  ['studio', 'Studio', 'mdi:desk'],
  ['porch', 'Porch', 'mdi:door'],
];

function areaName(id: string): string {
  return AREAS.find((a) => a[0] === id)?.[1] ?? id;
}

/** Build a fresh Demo House. `wledHost` is where the fake WLED JSON API listens (e.g. "127.0.0.1:8125").
 * `pixels` adds "Demo Pixels", an ESPHome addressable strip in the studio (user driver tests). */
export function buildDemoHouse(opts: { wledHost?: string; pixels?: boolean; sources?: boolean } = {}): DemoHouse {
  const wledHost = opts.wledHost ?? '127.0.0.1:8125';
  const areas: AreaEntry[] = AREAS.map(([area_id, name, icon]) => ({
    area_id,
    name,
    icon,
    floor_id: null,
    aliases: [],
    labels: [],
    picture: null,
  }));

  const configEntries: ConfigEntry[] = [
    { entry_id: 'entry_demo_bulbs', domain: 'demo_bulbs', title: 'Demo Bulbs', source: 'user', state: 'loaded', disabled_by: null },
    { entry_id: 'entry_wled_tv', domain: 'wled', title: 'TV Strip', source: 'zeroconf', state: 'loaded', disabled_by: null, data: { host: wledHost } },
    { entry_id: 'entry_group_living', domain: 'group', title: 'Living Room Lamps', source: 'user', state: 'loaded', disabled_by: null },
    { entry_id: 'entry_sun', domain: 'sun', title: 'Sun', source: 'import', state: 'loaded', disabled_by: null },
  ];

  const devices: DeviceEntry[] = [];
  const entities: EntityEntry[] = [];
  const states: HaState[] = [];

  for (const spec of LIGHTS) {
    const deviceId = `dev_${spec.id}`;
    devices.push({
      id: deviceId,
      name: spec.area ? `${areaName(spec.area)} ${spec.name}` : spec.name,
      name_by_user: null,
      manufacturer: 'Demo Lighting Co.',
      model: spec.kind === 'onoff' ? 'Switch Module' : spec.kind === 'ct' ? 'White Ambiance' : 'Colour Bulb',
      area_id: spec.area,
      config_entries: ['entry_demo_bulbs'],
      configuration_url: null,
      identifiers: [['demo_bulbs', spec.id]],
      disabled_by: null,
      entry_type: null,
      via_device_id: null,
    });
    entities.push({
      entity_id: `light.${spec.id}`,
      id: `ent_${spec.id}`,
      name: null,
      original_name: null,
      platform: 'demo_bulbs',
      device_id: deviceId,
      area_id: null,
      config_entry_id: 'entry_demo_bulbs',
      disabled_by: null,
      hidden_by: null,
      entity_category: null,
      icon: null,
      labels: [],
    });
    const on = Boolean(spec.on);
    states.push(
      spec.unavailable
        ? makeState(`light.${spec.id}`, 'unavailable', {
            friendly_name: `${spec.area ? areaName(spec.area) + ' ' : ''}${spec.name}`,
            supported_color_modes: ['color_temp', 'hs'],
            supported_features: 40,
            restored: true,
          })
        : makeState(`light.${spec.id}`, on ? 'on' : 'off', lightAttributes(spec, on)),
    );
  }

  // WLED strip in the living room.
  devices.push({
    id: 'dev_wled_tv',
    name: 'TV Strip',
    name_by_user: null,
    manufacturer: 'WLED',
    model: 'FOSS',
    area_id: 'living_room',
    config_entries: ['entry_wled_tv'],
    configuration_url: `http://${wledHost}`,
    identifiers: [['wled', 'demo-wled-0001']],
    disabled_by: null,
    entry_type: null,
    via_device_id: null,
  });
  entities.push({
    entity_id: 'light.tv_strip',
    id: 'ent_wled_tv',
    unique_id: '000000000000_0',
    name: null,
    original_name: null,
    platform: 'wled',
    device_id: 'dev_wled_tv',
    area_id: null,
    config_entry_id: 'entry_wled_tv',
    disabled_by: null,
    hidden_by: null,
    entity_category: null,
    icon: null,
    labels: [],
  });
  states.push(
    makeState('light.tv_strip', 'on', {
      friendly_name: 'TV Strip',
      supported_color_modes: ['rgb'],
      supported_features: 36,
      color_mode: 'rgb',
      brightness: 128,
      rgb_color: [255, 120, 40],
      hs_color: [24, 84],
      effect: 'Solid',
      effect_list: ['Solid', 'Blink', 'Breathe', 'Rainbow', 'Colorloop'],
    }),
  );

  // Light group (helper, no device), assigned to the living room on the entity.
  entities.push({
    entity_id: 'light.living_room_lamps',
    id: 'ent_group_living',
    name: null,
    original_name: 'Living Room Lamps',
    platform: 'group',
    device_id: null,
    area_id: 'living_room',
    config_entry_id: 'entry_group_living',
    disabled_by: null,
    hidden_by: null,
    entity_category: null,
    icon: null,
    labels: [],
  });
  states.push(
    makeState('light.living_room_lamps', 'on', {
      friendly_name: 'Living Room Lamps',
      entity_id: ['light.living_room_standing_lamp', 'light.living_room_reading_lamp'],
      supported_color_modes: ['color_temp', 'xy'],
      supported_features: 40,
      min_color_temp_kelvin: 2000,
      max_color_temp_kelvin: 6500,
      color_mode: 'xy',
      brightness: 180,
      hs_color: [30, 60],
      xy_color: [0.5, 0.4],
    }),
  );

  // Sun.
  entities.push({
    entity_id: 'sun.sun',
    id: 'ent_sun',
    name: null,
    original_name: 'Sun',
    platform: 'sun',
    device_id: null,
    area_id: null,
    config_entry_id: 'entry_sun',
    disabled_by: null,
    hidden_by: null,
    entity_category: null,
    icon: null,
    labels: [],
  });
  states.push(
    makeState('sun.sun', 'above_horizon', {
      friendly_name: 'Sun',
      next_setting: '2026-01-01T16:30:00+00:00',
      next_rising: '2026-01-02T07:45:00+00:00',
      elevation: 12.5,
      azimuth: 180.0,
      rising: false,
    }),
  );

  // Scenes.
  const scenes: DemoHouse['scenes'] = {
    'scene.relax': {
      'light.living_room_ceiling': { state: 'on', attributes: { brightness: 90, hs_color: [28, 70] } },
      'light.living_room_standing_lamp': { state: 'on', attributes: { brightness: 120, hs_color: [35, 55] } },
      'light.kitchen_counter': { state: 'off' },
    },
    'scene.movie': {
      'light.living_room_ceiling': { state: 'off' },
      'light.living_room_standing_lamp': { state: 'on', attributes: { brightness: 30, hs_color: [240, 80] } },
      'light.tv_strip': { state: 'on', attributes: { brightness: 80, hs_color: [260, 90] } },
    },
    'scene.focus': {
      'light.studio_desk': { state: 'on', attributes: { brightness: 255, color_temp_kelvin: 5000 } },
      'light.kitchen_counter': { state: 'on', attributes: { brightness: 255, color_temp_kelvin: 4500 } },
    },
    'scene.party': {
      'light.living_room_ceiling': { state: 'on', attributes: { brightness: 255, hs_color: [300, 100] } },
      'light.living_room_standing_lamp': { state: 'on', attributes: { brightness: 255, hs_color: [180, 100] } },
      'light.tv_strip': { state: 'on', attributes: { brightness: 255, hs_color: [60, 100] } },
    },
  };
  for (const [sceneId, targets] of Object.entries(scenes)) {
    const name = sceneId.slice('scene.'.length);
    const friendly = name.charAt(0).toUpperCase() + name.slice(1);
    states.push(makeState(sceneId, 'unknown', { friendly_name: friendly, entity_id: Object.keys(targets), id: `demo_${name}` }));
  }

  if (opts.pixels) addDemoPixels(configEntries, devices, entities, states);
  if (opts.sources) addColourSources(entities, states);

  return { areas, devices, entities, configEntries, states, scenes };
}

/** "Demo Pixels": an ESPHome addressable LED strip (platform esphome) with a few light effects. */
function addDemoPixels(configEntries: ConfigEntry[], devices: DeviceEntry[], entities: EntityEntry[], states: HaState[]) {
  configEntries.push({ entry_id: 'entry_esphome_pixels', domain: 'esphome', title: 'demo-pixels', source: 'zeroconf', state: 'loaded', disabled_by: null });
  devices.push({
    id: 'dev_demo_pixels',
    name: 'demo-pixels',
    name_by_user: null,
    manufacturer: 'Espressif',
    model: 'esp32dev',
    area_id: 'studio',
    config_entries: ['entry_esphome_pixels'],
    configuration_url: null,
    identifiers: [['esphome', 'demo-pixels']],
    disabled_by: null,
    entry_type: null,
    via_device_id: null,
  });
  entities.push({
    entity_id: 'light.demo_pixels',
    id: 'ent_demo_pixels',
    name: null,
    original_name: 'Demo Pixels',
    platform: 'esphome',
    device_id: 'dev_demo_pixels',
    area_id: null,
    config_entry_id: 'entry_esphome_pixels',
    disabled_by: null,
    hidden_by: null,
    entity_category: null,
    icon: null,
    labels: [],
  });
  states.push(
    makeState('light.demo_pixels', 'on', {
      friendly_name: 'Demo Pixels',
      supported_color_modes: ['rgb'],
      supported_features: 44,
      color_mode: 'rgb',
      brightness: 150,
      rgb_color: [255, 60, 200],
      hs_color: [312, 76],
      effect: 'None',
      effect_list: ['None', 'Rainbow', 'Twinkle'],
    }),
  );
}

export const DEMO_SPEAKER = 'media_player.living_room_speaker';
export const DEMO_PALETTE_SENSOR = 'sensor.demo_palette';

/**
 * Colour sources for sync: a sensor whose `palette` attribute holds hex colours, and a media player whose
 * entity_picture the fake HA serves (server.ts: /api/media_player_proxy/<entity id>, PNG by default).
 */
function addColourSources(entities: EntityEntry[], states: HaState[]) {
  const entity = (entity_id: string, platform: string, name: string): EntityEntry => ({
    entity_id,
    id: `ent_${entity_id.replace(/\W/g, '_')}`,
    name: null,
    original_name: name,
    platform,
    device_id: null,
    area_id: null,
    config_entry_id: null,
    disabled_by: null,
    hidden_by: null,
    entity_category: null,
    icon: null,
    labels: [],
  });
  entities.push(entity(DEMO_PALETTE_SENSOR, 'template', 'Demo Palette'), entity(DEMO_SPEAKER, 'demo', 'Living Room Speaker'));
  states.push(
    makeState(DEMO_PALETTE_SENSOR, 'ok', { friendly_name: 'Demo Palette', palette: ['#e04030', '#30a0e0', '#f0c020'] }),
    makeState(DEMO_SPEAKER, 'playing', {
      friendly_name: 'Living Room Speaker',
      media_title: 'Demo Song',
      media_artist: 'Demo Band',
      entity_picture: `/api/media_player_proxy/${DEMO_SPEAKER}?cache=1`,
      supported_features: 152463,
    }),
  );
}
