import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { startFakeHa, type FakeHa } from '../src/index.js';

describe('fake HA', () => {
  let fake: FakeHa;
  beforeAll(async () => {
    fake = await startFakeHa({ token: 't' });
  });
  afterAll(async () => {
    await fake.close();
  });

  it('applies scenes and emits state_changed', async () => {
    const ws = new WebSocket(fake.url);
    const msgs: Record<string, unknown>[] = [];
    ws.on('message', (raw) => msgs.push(JSON.parse(String(raw)) as Record<string, unknown>));
    await new Promise((r) => ws.once('open', r));
    ws.send(JSON.stringify({ type: 'auth', access_token: 't' }));
    ws.send(JSON.stringify({ id: 1, type: 'subscribe_events', event_type: 'state_changed' }));
    ws.send(JSON.stringify({ id: 2, type: 'call_service', domain: 'scene', service: 'turn_on', target: { entity_id: 'scene.movie' } }));
    await new Promise((r) => setTimeout(r, 100));
    ws.close();
    expect(msgs[0]?.type).toBe('auth_required');
    expect(msgs.find((m) => m.id === 2)).toMatchObject({ success: true });
    expect(msgs.filter((m) => m.type === 'event').length).toBeGreaterThanOrEqual(3);
    expect(fake.getState('light.living_room_ceiling')?.state).toBe('off');
    expect(fake.getState('light.tv_strip')?.attributes.hs_color).toEqual([260, 90]);
  });

  it('serves the fake WLED JSON API and mirrors it into HA', async () => {
    const base = `http://${fake.wled.host}`;
    expect(((await (await fetch(`${base}/json/info`)).json()) as { brand: string }).brand).toBe('WLED');
    expect(await (await fetch(`${base}/json/eff`)).json()).toContain('Rainbow');
    expect(await (await fetch(`${base}/json/pal`)).json()).toContain('* Color Gradient');
    await fetch(`${base}/json/state`, { method: 'POST', body: JSON.stringify({ on: true, bri: 77, seg: [{ col: [[0, 0, 255]], pal: 4 }] }) });
    const state = (await (await fetch(`${base}/json/state`)).json()) as { bri: number; seg: { pal: number }[] };
    expect(state.bri).toBe(77);
    expect(state.seg[0]?.pal).toBe(4);
    expect(fake.getState('light.tv_strip')?.attributes.brightness).toBe(77);
  });

  it('serves the WLED live view: /json/live and binary L frames on /ws after {"lv":true}', async () => {
    const base = `http://${fake.wled.host}`;
    const live = (await (await fetch(`${base}/json/live`)).json()) as { leds: string[]; n: number };
    expect(live.n).toBe(1);
    expect(live.leds).toHaveLength(60);
    expect(live.leds[0]).toMatch(/^[0-9A-F]{6}$/);
    const ws = new WebSocket(`ws://${fake.wled.host}/ws`);
    const frames: Buffer[] = [];
    const texts: string[] = [];
    ws.on('message', (raw: Buffer, binary) => (binary ? frames.push(raw) : texts.push(String(raw))));
    await new Promise((r) => ws.once('open', r));
    ws.send(JSON.stringify({ lv: true }));
    await new Promise((r) => setTimeout(r, 150));
    ws.close();
    expect(JSON.parse(texts[0]!)).toHaveProperty('state.seg');
    expect(frames.length).toBeGreaterThanOrEqual(2);
    expect(frames[0]![0]).toBe(0x4c);
    expect(frames[0]![1]).toBe(1);
    expect(frames[0]!.length).toBe(2 + 60 * 3);
  });
});
