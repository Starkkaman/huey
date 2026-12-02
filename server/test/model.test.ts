import { describe, expect, it } from 'vitest';
import { buildDemoHouse } from '../../test/fake-ha/src/fixture.js';
import { buildModel, OTHER_ROOM_ID } from '../src/model.js';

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

  it('derives capabilities and kinds', () => {
    expect(light('light.kitchen_counter').capabilities).toMatchObject({ color: false, colorTemp: true, brightness: true, minKelvin: 2700, maxKelvin: 5000 });
    expect(light('light.bedroom_ceiling').capabilities).toMatchObject({ color: false, colorTemp: false, brightness: false });
    expect(light('light.studio_spot').available).toBe(false);
    expect(light('light.living_room_lamps')).toMatchObject({ kind: 'group', areaId: 'living_room' });
    expect(light('light.living_room_lamps').members).toHaveLength(2);
    expect(light('light.tv_strip')).toMatchObject({ kind: 'strip', platform: 'wled', wledHost: '127.0.0.1:9999', areaId: 'living_room' });
    expect(model.sun?.state).toBe('above_horizon');
  });
});
