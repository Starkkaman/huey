import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFakeHa, type FakeHa } from '../../test/fake-ha/src/index.js';
import { HaClient, HaError, type HaEvent } from '../src/ha.js';

const TOKEN = 'test-token';

describe('HaClient against the fake HA', () => {
  let fake: FakeHa;
  beforeAll(async () => {
    fake = await startFakeHa({ token: TOKEN });
  });
  afterAll(async () => {
    await fake.close();
  });

  it('rejects a bad token', async () => {
    const ha = new HaClient({ url: fake.url, token: 'wrong' });
    await expect(ha.connect()).rejects.toBeInstanceOf(HaError);
    ha.close();
  });

  it('authenticates, lists registries and round-trips call_service', async () => {
    const ha = new HaClient({ url: fake.url, token: TOKEN });
    await ha.connect();
    expect(ha.haVersion).toBeTruthy();
    expect((await ha.listAreas()).map((a) => a.name)).toContain('Porch');
    expect((await ha.listConfigEntries('wled'))[0]?.domain).toBe('wled');

    const events: HaEvent[] = [];
    await ha.subscribeEvents('state_changed', (e) => events.push(e));
    await ha.callService('light', 'turn_on', { hs_color: [200, 80], brightness: 50 }, { entity_id: 'light.porch_lantern' });
    await ha.callService('light', 'turn_on', { hs_color: [120, 90] }, { entity_id: 'light.studio_desk' });

    const desk = (await ha.getStates()).find((s) => s.entity_id === 'light.studio_desk');
    expect(desk?.attributes.hs_color).toEqual([120, 90]);
    expect(events.some((e) => e.data.entity_id === 'light.studio_desk')).toBe(true);
    expect(fake.calls.at(-1)).toMatchObject({ domain: 'light', service: 'turn_on' });

    await expect(ha.callService('nope', 'nothing')).rejects.toBeInstanceOf(HaError);
    ha.close();
  });

  it('keeps an entity map with subscribeEntities', async () => {
    const ha = new HaClient({ url: fake.url, token: TOKEN });
    await ha.connect();
    let latest = new Map<string, { state: string }>();
    await ha.subscribeEntities((states) => (latest = states));
    expect(latest.get('light.kitchen_counter')?.state).toBe('on');
    await ha.callService('light', 'turn_off', {}, { entity_id: 'light.kitchen_counter' });
    await new Promise((r) => setTimeout(r, 50));
    expect(latest.get('light.kitchen_counter')?.state).toBe('off');
    ha.close();
  });
});
