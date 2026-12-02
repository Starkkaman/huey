import { describe, expect, it } from 'vitest';
import { buildDemoHouse } from '../../test/fake-ha/src/fixture.js';
import { builtinRegistry, PRIORITY, type DriverContext } from '../src/drivers/index.js';
import type { HaState } from '../src/ha-types.js';
import { diffLight, guessIcon, Live } from '../src/live.js';
import { buildModel, OTHER_ROOM_ID } from '../src/model.js';
import type { Light, LightPatch } from '../src/protocol.js';
import { applySettingsPatch, defaultSettings } from '../src/settings.js';

describe('buildModel (Demo House)', () => {
  const house = buildDemoHouse({ wledHost: '127.0.0.1:9999' });
  const model = buildModel(house, house.states);
  const light = (id: string) => model.lights.find((l) => l.id === id)!;

  it('groups lights into HA areas plus Other', () => {
    expect(model.rooms.map((r) => r.name)).toEqual(['Living Room', 'Kitchen', 'Bedroom', 'Studio', 'Porch', 'Other']);
    expect(model.rooms.find((r) => r.id === OTHER_ROOM_ID)?.lights).toEqual(['light.hallway_night_light']);
    expect(model.rooms.find((r) => r.id === 'kitchen')?.lights).toHaveLength(3);
    expect(model.lights).toHaveLength(15);
  });

  it('uses the entity area first, then the device area, else Other', () => {
    // Entity area wins over the device area.
    const reg = structuredClone(house);
    reg.entities.find((e) => e.entity_id === 'light.kitchen_counter')!.area_id = 'porch';
    // An area id that no longer exists falls back to Other.
    reg.devices.find((d) => d.id === 'dev_studio_desk')!.area_id = 'gone';
    const m = buildModel(reg, reg.states);
    expect(m.lights.find((l) => l.id === 'light.kitchen_counter')).toMatchObject({ areaId: 'porch', roomId: 'porch' });
    expect(m.lights.find((l) => l.id === 'light.studio_desk')?.roomId).toBe(OTHER_ROOM_ID);
    expect(m.rooms.find((r) => r.id === OTHER_ROOM_ID)?.lights).toContain('light.studio_desk');
    // Group helper without a device takes its entity area.
    expect(light('light.living_room_lamps')).toMatchObject({ areaId: 'living_room', deviceId: null });
  });

  it('derives capabilities, kinds and groups', () => {
    expect(light('light.kitchen_counter').capabilities).toMatchObject({ color: false, colorTemp: true, brightness: true, minKelvin: 2700, maxKelvin: 5000 });
    expect(light('light.bedroom_ceiling')).toMatchObject({ kind: 'onoff', capabilities: { color: false, colorTemp: false, brightness: false } });
    expect(light('light.studio_spot').available).toBe(false);
    expect(light('light.living_room_lamps')).toMatchObject({ kind: 'group', members: ['light.living_room_standing_lamp', 'light.living_room_reading_lamp'] });
    expect(light('light.tv_strip')).toMatchObject({ kind: 'bulb', platform: 'wled', wledHost: '127.0.0.1:9999', areaId: 'living_room' });
    expect(model.sun?.state).toBe('above_horizon');
  });

  it('lists scenes with their member entities', () => {
    expect(model.scenes.map((s) => s.name)).toEqual(['Focus', 'Movie', 'Party', 'Relax']);
    expect(model.scenes.find((s) => s.id === 'scene.focus')?.members).toEqual(['light.studio_desk', 'light.kitchen_counter']);
  });
});

function makeLive(states?: HaState[]) {
  const house = buildDemoHouse();
  const drivers = builtinRegistry();
  let settings = defaultSettings();
  const ctx = {} as DriverContext;
  const live = new Live({ drivers, ctx: () => ctx, settings: () => settings, stops: () => ({}) });
  const map = new Map((states ?? house.states).map((s) => [s.entity_id, s]));
  live.setStates(map, []);
  live.setRegistry(house);
  return {
    house,
    live,
    map,
    setSettings: (patch: object) => {
      settings = applySettingsPatch(settings, patch);
      live.refresh();
    },
  };
}

describe('Live wire view', () => {
  it('maps HA state to wire lights', () => {
    const { live } = makeLive();
    const desk = live.light('light.studio_desk')!;
    expect(desk).toMatchObject({
      driver: 'ha-light',
      kind: 'bulb',
      roomId: 'studio',
      on: true,
      mode: 'colour',
      hs: [30, 0.6],
      minKelvin: 2000,
      maxKelvin: 6500,
      caps: { colour: true, white: true, brightness: true },
    });
    expect(desk.brightness).toBeCloseTo(180 / 255);
    expect(live.light('light.kitchen_counter')).toMatchObject({ mode: 'white', kelvin: 3000, caps: { colour: false, white: true } });
    expect(live.light('light.kitchen_counter')?.hs).toBeUndefined();
    expect(live.light('light.bedroom_ceiling')).toMatchObject({ kind: 'onoff', mode: 'onoff', brightness: 1 });
    expect(live.light('light.porch_lantern')).toMatchObject({ kind: 'bulb', mode: 'white', caps: { colour: false, white: false, brightness: true } });
    expect(live.light('light.living_room_lamps')).toMatchObject({ driver: 'group', members: ['light.living_room_standing_lamp', 'light.living_room_reading_lamp'] });
    expect(live.light('light.tv_strip')).toMatchObject({ driver: 'wled', kind: 'bulb' });
  });

  it('builds the snapshot: rooms, scenes (colours from members), sun', () => {
    const { live } = makeLive();
    const snap = live.snapshot([]);
    expect(snap.rooms.map((r) => [r.name, r.order, r.hidden])).toEqual([
      ['Living Room', 0, false],
      ['Kitchen', 1, false],
      ['Bedroom', 2, false],
      ['Studio', 3, false],
      ['Porch', 4, false],
      ['Other', 5, false],
    ]);
    expect(snap.rooms[0]?.lightIds).toContain('light.tv_strip');
    expect(snap.sun).toBe('day');
    expect(snap.sources).toEqual([]);
    const focus = snap.scenes.find((s) => s.id === 'scene.focus')!;
    expect(focus.colours).toHaveLength(2); // desk (colour) + counter (white)
    expect(focus.colours.every((c) => /^#[0-9a-f]{6}$/.test(c))).toBe(true);
    // Relax: ceiling + standing lamp share hs [30, 0.6] (deduplicated), counter is on but white.
    expect(snap.scenes.find((s) => s.id === 'scene.relax')!.colours).toHaveLength(2);
  });

  it('applies room order, hidden rooms and light icons from settings', () => {
    const { live, setSettings } = makeLive();
    let structure = 0;
    live.on('structure', () => structure++);
    setSettings({ roomOrder: ['porch', 'kitchen'], hiddenRooms: ['bedroom'], lightIcons: { 'light.studio_desk': 'spot' } });
    const rooms = live.snapshot([]).rooms;
    expect(rooms.map((r) => r.id).slice(0, 3)).toEqual(['porch', 'kitchen', 'living_room']);
    expect(rooms.find((r) => r.id === 'bedroom')?.hidden).toBe(true);
    expect(live.light('light.studio_desk')?.icon).toBe('spot');
    expect(structure).toBe(1);
  });

  it('emits patches with only changed fields, remembers colour while off', () => {
    const { live, map } = makeLive();
    const patches: LightPatch[][] = [];
    live.on('patches', (p: LightPatch[]) => patches.push(p));
    const desk = map.get('light.studio_desk')!;
    map.set('light.studio_desk', { ...desk, state: 'off', attributes: { ...desk.attributes, color_mode: null, brightness: null, hs_color: null } });
    live.setStates(map, ['light.studio_desk']);
    expect(patches).toEqual([[{ id: 'light.studio_desk', on: false }]]);
    expect(live.light('light.studio_desk')).toMatchObject({ hs: [30, 0.6], mode: 'colour' });

    map.set('light.studio_desk', { ...desk, attributes: { ...desk.attributes, color_mode: 'color_temp', color_temp_kelvin: 2700 } });
    live.setStates(map, ['light.studio_desk']);
    expect(patches[1]).toEqual([{ id: 'light.studio_desk', on: true, mode: 'white', kelvin: 2700, hs: null }]);
    // Non-light changes are ignored.
    live.setStates(map, ['sensor.outside']);
    expect(patches).toHaveLength(2);
  });

  it('flags structure changes (night, new lights)', () => {
    const { live, map } = makeLive();
    let structure = 0;
    live.on('structure', () => structure++);
    const sun = map.get('sun.sun')!;
    map.set('sun.sun', { ...sun, state: 'below_horizon' });
    live.setStates(map, ['sun.sun']);
    expect(structure).toBe(1);
    expect(live.snapshot([]).sun).toBe('night');
    map.delete('light.porch_lantern');
    live.setStates(map, ['light.porch_lantern']);
    expect(structure).toBe(2);
    expect(live.light('light.porch_lantern')).toBeUndefined();
  });

  it('marks lights as strips when a driver declares stops', () => {
    const house = buildDemoHouse();
    const drivers = builtinRegistry();
    drivers.register({
      id: 'test-strip',
      minIntervalMs: 100,
      match: (l) => l.platform === 'wled',
      caps: () => ({ colour: true, white: false, brightness: true, maxStops: 3 }),
      apply: async () => {},
    }, PRIORITY.user);
    const live = new Live({ drivers, ctx: () => ({}) as DriverContext, settings: defaultSettings, stops: () => ({ 'light.tv_strip': [[0, 1], [120, 1]] }) });
    live.setStates(new Map(house.states.map((s) => [s.entity_id, s])), []);
    live.setRegistry(house);
    expect(live.light('light.tv_strip')).toMatchObject({ driver: 'test-strip', kind: 'strip', icon: 'strip', stops: [[0, 1], [120, 1]] });
  });
});

describe('helpers', () => {
  it('guesses icons from names', () => {
    expect(guessIcon('Living Room Standing Lamp', 'bulb')).toBe('floor');
    expect(guessIcon('Kitchen Pendant Left', 'bulb')).toBe('ceiling');
    expect(guessIcon('Desk Lamp', 'bulb')).toBe('lamp');
    expect(guessIcon('Anything', 'strip')).toBe('strip');
    expect(guessIcon('Counter', 'bulb')).toBe('bulb');
  });

  it('diffLight returns null when nothing changed', () => {
    const l: Light = {
      id: 'light.x',
      name: 'X',
      roomId: 'r',
      driver: 'ha-light',
      kind: 'bulb',
      icon: 'bulb',
      available: true,
      on: true,
      brightness: 1,
      mode: 'colour',
      caps: { colour: true, white: false, brightness: true },
    };
    expect(diffLight(l, structuredClone(l))).toBeNull();
  });
});
