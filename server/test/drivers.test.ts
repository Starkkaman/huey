import { describe, expect, it } from 'vitest';
import { buildDemoHouse } from '../../test/fake-ha/src/fixture.js';
import { builtinRegistry, PRIORITY, type Driver, type DriverCommand, type DriverContext } from '../src/drivers/index.js';
import { haServiceCall } from '../src/drivers/ha-light.js';
import { log } from '../src/log.js';
import { buildModel } from '../src/model.js';

const house = buildDemoHouse();
const model = buildModel(house, house.states);
const byId = new Map(model.lights.map((l) => [l.id, l]));

function context(reg = builtinRegistry()) {
  const calls: { domain: string; service: string; data: Record<string, unknown>; target: Record<string, unknown> }[] = [];
  const ctx: DriverContext = {
    light: (id) => byId.get(id),
    callService: async (domain, service, data = {}, target = {}) => {
      calls.push({ domain, service, data, target });
    },
    driverFor: (id) => reg.resolve(byId.get(id)!, ctx),
    fetch,
    log,
  };
  return { ctx, calls, reg };
}

describe('ha-light driver', () => {
  it('maps commands to light.turn_on / turn_off', () => {
    const desk = byId.get('light.studio_desk');
    expect(haServiceCall(desk, { lightId: 'x', hs: [200.04, 0.5], brightness: 0.42, transition: 0.4 })).toEqual({
      service: 'turn_on',
      data: { hs_color: [200, 50], brightness_pct: 42, transition: 0.4 },
    });
    expect(haServiceCall(desk, { lightId: 'x', kelvin: 9000 })).toEqual({ service: 'turn_on', data: { color_temp_kelvin: 6500 } });
    expect(haServiceCall(desk, { lightId: 'x', on: false, transition: 1 })).toEqual({ service: 'turn_off', data: { transition: 1 } });
    // White-only light ignores hs; on/off-only light gets a plain turn_on without transition.
    expect(haServiceCall(byId.get('light.kitchen_counter'), { lightId: 'x', hs: [10, 1], brightness: 1 }).data).toEqual({ brightness_pct: 100 });
    expect(haServiceCall(byId.get('light.bedroom_ceiling'), { lightId: 'x', hs: [10, 1], brightness: 0.5, transition: 0.4 })).toEqual({
      service: 'turn_on',
      data: {},
    });
  });

  it('calls HA with the entity as target', async () => {
    const { ctx, calls } = context();
    await ctx.driverFor('light.studio_desk')!.apply({ lightId: 'light.studio_desk', brightness: 1 }, ctx);
    expect(calls).toEqual([{ domain: 'light', service: 'turn_on', data: { brightness_pct: 100 }, target: { entity_id: 'light.studio_desk' } }]);
  });
});

describe('group driver', () => {
  it('sends whole-group commands to the group entity', async () => {
    const { ctx, calls } = context();
    const g = ctx.driverFor('light.living_room_lamps')!;
    expect(g.id).toBe('group');
    await g.apply({ lightId: 'light.living_room_lamps', hs: [120, 1] }, ctx);
    expect(calls).toEqual([{ domain: 'light', service: 'turn_on', data: { hs_color: [120, 100] }, target: { entity_id: 'light.living_room_lamps' } }]);
  });

  it("delegates per-member commands to the members' drivers", async () => {
    const reg = builtinRegistry();
    const seen: DriverCommand[] = [];
    const special: Driver = {
      id: 'special',
      minIntervalMs: 100,
      match: (l) => l.id === 'light.living_room_reading_lamp',
      caps: () => ({ colour: true, white: false, brightness: true }),
      apply: async (cmd) => void seen.push(cmd),
    };
    reg.register(special, PRIORITY.user);
    const { ctx, calls } = context(reg);
    await reg.get('group')!.apply(
      {
        lightId: 'light.living_room_lamps',
        brightness: 0.5,
        perMember: { 'light.living_room_standing_lamp': { hs: [10, 1] }, 'light.living_room_reading_lamp': { hs: [200, 1] }, 'light.not_a_member': {} },
      },
      ctx,
    );
    expect(calls).toEqual([
      { domain: 'light', service: 'turn_on', data: { hs_color: [10, 100], brightness_pct: 50 }, target: { entity_id: 'light.living_room_standing_lamp' } },
    ]);
    expect(seen).toEqual([{ lightId: 'light.living_room_reading_lamp', hs: [200, 1], brightness: 0.5 }]);
  });

  it('reports member failures', async () => {
    const { ctx } = context();
    ctx.callService = async () => {
      throw new Error('nope');
    };
    await expect(
      ctx.driverFor('light.living_room_lamps')!.apply({ lightId: 'light.living_room_lamps', perMember: { 'light.living_room_standing_lamp': { brightness: 1 } } }, ctx),
    ).rejects.toThrow('1 of 1 members failed: nope');
  });
});

describe('DriverRegistry', () => {
  it('orders by priority, replaces by id and skips throwing matchers', () => {
    const reg = builtinRegistry();
    expect(reg.list().map((d) => d.id)).toEqual(['wled', 'group', 'ha-light']);
    const bad: Driver = { id: 'bad', minIntervalMs: 1, match: () => { throw new Error('x'); }, caps: () => ({ colour: false, white: false, brightness: false }), apply: async () => {} };
    reg.register(bad, PRIORITY.user);
    const { ctx } = context(reg);
    expect(reg.resolve(byId.get('light.studio_desk')!, ctx)?.id).toBe('ha-light');
    reg.register({ ...bad, match: () => true }, PRIORITY.user);
    expect(reg.list().map((d) => d.id)).toEqual(['bad', 'wled', 'group', 'ha-light']);
    reg.unregister('bad');
    expect(reg.get('bad')).toBeUndefined();
  });
});
