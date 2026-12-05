// End to end: fake HA ⇄ Huey server ⇄ a browser-like websocket client.
import { VERSION } from '../src/hub.js';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { startFakeHa, type FakeHa } from '../../test/fake-ha/src/index.js';
import { startApp, type App } from '../src/app.js';
import type { LightPatch, ServerMessage, Snapshot } from '../src/protocol.js';

const TOKEN = 'test-token';
type AnyMsg = ServerMessage & Record<string, unknown>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(fn: () => T | undefined | false, timeout = 3000): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(10);
  }
}

class Client {
  msgs: { at: number; msg: AnyMsg }[] = [];
  private nextId = 1;
  constructor(private ws: WebSocket) {
    ws.on('message', (raw) => this.msgs.push({ at: Date.now(), msg: JSON.parse(String(raw)) as AnyMsg }));
  }
  static async open(port: number) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`);
    const c = new Client(ws);
    await new Promise((r, j) => ws.once('open', r).once('error', j));
    return c;
  }
  of<T extends AnyMsg['type']>(type: T) {
    return this.msgs.filter((m) => m.msg.type === type).map((m) => m.msg as Extract<AnyMsg, { type: T }>);
  }
  /** Send a request and wait for its result. */
  async req(msg: Record<string, unknown>) {
    const id = this.nextId++;
    this.ws.send(JSON.stringify({ ...msg, id }));
    return until(() => this.of('result').find((r) => r.id === id), 4000);
  }
  close() {
    this.ws.close();
  }
}

describe('Huey server against the fake HA', () => {
  let fake: FakeHa;
  let app: App;
  let dir: string;
  let c: Client;

  const startHuey = () => startApp({ port: 0, host: '127.0.0.1', haUrl: fake.url, haToken: TOKEN, webDir: dir, dataDir: dir, dev: true });
  const lightCalls = (id: string) => fake.calls.filter((x) => x.target.entity_id === id);

  beforeAll(async () => {
    fake = await startFakeHa({ token: TOKEN });
    dir = await mkdtemp(path.join(tmpdir(), 'huey-app-'));
    app = await startHuey();
    await until(() => app.live.light('light.studio_desk'));
  });
  afterAll(async () => {
    await app.close();
    await fake.close();
    await rm(dir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    c?.close();
    c = await Client.open(app.port);
    await until(() => c.of('snapshot').length > 0);
    fake.calls.length = 0;
    fake.failService = null;
  });

  it('sends hello then a snapshot on connect', () => {
    expect(c.msgs[0]?.msg).toMatchObject({ type: 'hello', version: VERSION, wizardDone: false, settings: { theme: 'auto' } });
    const snap = c.msgs[1]?.msg as unknown as Snapshot & { type: string };
    expect(snap.type).toBe('snapshot');
    expect(snap.rooms.map((r) => r.id)).toContain('_other');
    expect(snap.lights).toHaveLength(15);
    expect(snap.scenes.map((s) => s.id)).toContain('scene.movie');
    expect(snap.effects).toEqual([]);
  });

  it('setMany → one light.turn_on per light, then coalesced updates per light', async () => {
    const r = await c.req({
      type: 'setMany',
      items: [
        { lightId: 'light.kitchen_pendant_left', hs: [0, 1], brightness: 0.5 },
        { lightId: 'light.kitchen_pendant_right', hs: [120, 0.5] },
        { lightId: 'light.kitchen_counter', kelvin: 4000 },
      ],
    });
    expect(r.ok).toBe(true);
    await until(() => fake.calls.length >= 3);
    expect(fake.calls).toEqual([
      { domain: 'light', service: 'turn_on', service_data: { hs_color: [0, 100], brightness_pct: 50, transition: 0.4 }, target: { entity_id: 'light.kitchen_pendant_left' } },
      { domain: 'light', service: 'turn_on', service_data: { hs_color: [120, 50], transition: 0.4 }, target: { entity_id: 'light.kitchen_pendant_right' } },
      { domain: 'light', service: 'turn_on', service_data: { color_temp_kelvin: 4000, transition: 0.4 }, target: { entity_id: 'light.kitchen_counter' } },
    ]);
    await until(() => fake.getState('light.kitchen_counter')?.attributes.color_temp_kelvin === 4000);

    // A drag: 10 frames at ~30/s on one light → first frame now, then only the latest after ≥ 400 ms.
    fake.calls.length = 0;
    for (let i = 0; i < 10; i++) {
      c.req({ type: 'setMany', items: [{ lightId: 'light.living_room_ceiling', hs: [i * 10, 1] }] }).catch(() => {});
      await sleep(33);
    }
    await sleep(700);
    const calls = lightCalls('light.living_room_ceiling');
    expect(calls.length).toBeLessThanOrEqual(3);
    expect(calls.at(-1)?.service_data.hs_color).toEqual([90, 100]);
    expect(fake.getState('light.living_room_ceiling')?.attributes.hs_color).toEqual([90, 100]);
  });

  it('set reaches HA and the change comes back as a batched lights patch', async () => {
    c.msgs.length = 0;
    expect((await c.req({ type: 'set', lightIds: ['light.studio_desk'], hs: [200, 0.8], brightness: 1, transition: 2 })).ok).toBe(true);
    const patch = await until(() => c.of('lights').flatMap((m) => m.lights).find((p: LightPatch) => p.id === 'light.studio_desk' && p.hs));
    expect(patch.hs).toEqual([200, 0.8]);
    expect(lightCalls('light.studio_desk')[0]?.service_data).toEqual({ hs_color: [200, 80], brightness_pct: 100, transition: 2 });
  });

  it('batches light patches to at most 10 messages per second', async () => {
    c.msgs.length = 0;
    for (let i = 0; i < 40; i++) {
      fake.setState('light.porch_lantern', 'on', { ...fake.getState('light.porch_lantern')!.attributes, color_mode: 'brightness', brightness: 100 + i });
      await sleep(5);
    }
    await sleep(250);
    const sends = c.msgs.filter((m) => m.msg.type === 'lights');
    expect(sends.length).toBeGreaterThan(0);
    expect(sends.length).toBeLessThanOrEqual(4);
    for (let i = 1; i < sends.length; i++) expect(sends[i]!.at - sends[i - 1]!.at).toBeGreaterThanOrEqual(95);
    const last = sends.flatMap((m) => (m.msg as { lights: LightPatch[] }).lights).filter((p) => p.id === 'light.porch_lantern').at(-1);
    expect(last?.brightness).toBeCloseTo(139 / 255);
  });

  it('rejects unknown lights and bad values', async () => {
    expect(await c.req({ type: 'set', lightIds: ['light.nope'], brightness: 1 })).toMatchObject({ ok: false, error: 'unknown light: light.nope' });
    expect(await c.req({ type: 'set', lightIds: ['light.studio_desk'], hs: ['red', 1] })).toMatchObject({ ok: false });
    expect(await c.req({ type: 'set', lightIds: ['light.studio_desk'] })).toMatchObject({ ok: false });
    expect(await c.req({ type: 'bogus' })).toMatchObject({ ok: false, error: 'unknown message type: bogus' });
    expect(fake.calls).toEqual([]);
  });

  it('power turns lights off and on', async () => {
    expect((await c.req({ type: 'power', lightIds: ['light.bedroom_ceiling', 'light.bedroom_bedside_left'], on: true })).ok).toBe(true);
    await until(() => fake.getState('light.bedroom_ceiling')?.state === 'on' && fake.getState('light.bedroom_bedside_left')?.state === 'on');
    expect(lightCalls('light.bedroom_ceiling')[0]).toMatchObject({ service: 'turn_on', service_data: {} });
    await sleep(450);
    expect((await c.req({ type: 'power', lightIds: ['light.bedroom_ceiling'], on: false })).ok).toBe(true);
    await until(() => fake.getState('light.bedroom_ceiling')?.state === 'off');
    expect(lightCalls('light.bedroom_ceiling').map((x) => x.service)).toEqual(['turn_on', 'turn_off']);
  });

  it('activates a scene with one scene.turn_on call', async () => {
    expect((await c.req({ type: 'scene', sceneId: 'scene.movie' })).ok).toBe(true);
    expect(fake.calls[0]).toEqual({ domain: 'scene', service: 'turn_on', service_data: {}, target: { entity_id: 'scene.movie' } });
    await until(() => fake.getState('light.living_room_standing_lamp')?.attributes.brightness === 30);
    expect(await c.req({ type: 'scene', sceneId: 'scene.nope' })).toMatchObject({ ok: false });
  });

  it('saves the house as a scene', async () => {
    expect((await c.req({ type: 'sceneSave', name: 'Evening Glow', lightIds: ['light.studio_desk'] })).ok).toBe(true);
    expect(fake.calls[0]).toMatchObject({ domain: 'scene', service: 'create', service_data: { scene_id: 'evening_glow', snapshot_entities: ['light.studio_desk'] } });
    const snap = await until(() => c.of('snapshot').find((s) => s.scenes.some((x) => x.id === 'scene.evening_glow')));
    expect(snap.scenes.find((x) => x.id === 'scene.evening_glow')?.colours).toHaveLength(1);
  });

  it('test blinks a light at full for 0.4 s and restores it', async () => {
    const id = 'light.bedroom_bedside_right'; // off
    const t0 = Date.now();
    expect((await c.req({ type: 'test', lightId: id })).ok).toBe(true);
    await until(() => lightCalls(id).length >= 2);
    const elapsed = Date.now() - t0;
    expect(lightCalls(id)).toEqual([
      { domain: 'light', service: 'turn_on', service_data: { brightness_pct: 100, transition: 0 }, target: { entity_id: id } },
      { domain: 'light', service: 'turn_off', service_data: { transition: 0 }, target: { entity_id: id } },
    ]);
    expect(elapsed).toBeGreaterThanOrEqual(380);
    await until(() => fake.getState(id)?.state === 'off');
  });

  it('stores strip stops and says gradients are not supported yet', async () => {
    const r = await c.req({ type: 'stops', lightId: 'light.studio_desk', stops: [[0, 1], [120, 1], [240, 1]] });
    expect(r).toMatchObject({ ok: false, error: 'stored; gradients are not supported yet for this light' });
    expect(app.store.data.stops['light.studio_desk']).toEqual([[0, 1], [120, 1], [240, 1]]);
    expect(fake.calls).toEqual([]);
  });

  it('keeps effect runs, broadcasts them, and a direct set takes a light out', async () => {
    const r = await c.req({ type: 'effectStart', effect: 'breathe', lightIds: ['light.kitchen_pendant_left', 'light.kitchen_pendant_right'], params: { speed: 0.5 } });
    expect(r.ok).toBe(true);
    const runId = r.runId!;
    expect(runId).toBeTruthy();
    await until(() => c.of('effects').at(-1)?.effects.length === 1);
    expect((await c.req({ type: 'effectParams', runId, params: { speed: 0.8 } })).ok).toBe(true);
    await until(() => c.of('effects').at(-1)?.effects[0]?.params.speed === 0.8);
    await c.req({ type: 'set', lightIds: ['light.kitchen_pendant_left'], brightness: 0.3 });
    await until(() => c.of('effects').at(-1)?.effects[0]?.lightIds.join() === 'light.kitchen_pendant_right');
    expect((await c.req({ type: 'effectStop', runId })).ok).toBe(true);
    await until(() => c.of('effects').at(-1)?.effects.length === 0);
    expect(await c.req({ type: 'effectStop', runId })).toMatchObject({ ok: false, error: 'unknown runId' });
    // The engine animated both lights until the direct set; the set is the left light's last command.
    await until(() => fake.calls.filter((x) => x.target.entity_id === 'light.kitchen_pendant_left').at(-1)?.service_data.brightness_pct === 30);
  });

  it('turns failed calls into one toast that says what to do, and keeps going', async () => {
    fake.failService = (call) => (['light.porch_lantern', 'light.living_room_standing_lamp'].includes(call.target.entity_id as string) ? 'device offline' : null);
    await c.req({ type: 'set', lightIds: ['light.porch_lantern', 'light.living_room_standing_lamp', 'light.studio_desk'], brightness: 0.6 });
    await until(() => lightCalls('light.studio_desk').length === 1 && c.of('toast').length > 0);
    await sleep(600);
    const toasts = c.of('toast');
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatchObject({ type: 'toast', kind: 'error' });
    expect(toasts[0]!.text).toBe("2 lights didn't respond: Porch Lantern, Living Room Standing Lamp. Check they're powered and online in Home Assistant.");
    fake.failService = null;
    await sleep(450);
    await c.req({ type: 'set', lightIds: ['light.porch_lantern'], brightness: 0.7 });
    await until(() => fake.getState('light.porch_lantern')?.attributes.brightness === Math.round(0.7 * 255));
  });

  it('a light group and its members in one action: the group alone when they match, the members alone when they differ', async () => {
    const group = app.live.lightIds().find((id) => app.live.light(id)?.members?.length)!;
    const members = app.live.light(group)!.members!;
    expect(members.length).toBeGreaterThan(1);
    const ids = () => fake.calls.map((x) => x.target.entity_id);
    await c.req({ type: 'setMany', items: [group, ...members].map((lightId) => ({ lightId, hs: [200, 1] })) });
    await sleep(500);
    expect(ids()).toEqual([group]);
    await sleep(450);
    fake.calls.length = 0;
    await c.req({ type: 'setMany', items: [{ lightId: group, hs: [10, 1] }, ...members.map((lightId, i) => ({ lightId, hs: [100 + i * 60, 1] }))] });
    await sleep(500);
    expect(ids().sort()).toEqual([...members].sort());
    await sleep(450);
    fake.calls.length = 0;
    await c.req({ type: 'power', lightIds: [...members, group], on: false });
    await sleep(500);
    expect(ids()).toEqual([group]);
    await sleep(450);
    fake.calls.length = 0;
    await c.req({ type: 'setMany', items: [{ lightId: 'light.studio_desk', hs: [30, 1] }, { lightId: 'light.studio_desk', brightness: 0.4 }] });
    await sleep(500);
    expect(ids()).toEqual(['light.studio_desk']);
  });

  it('tells browsers when Home Assistant drops and comes back, without a toast per light', async () => {
    expect(await until(() => c.of('ha').at(-1))).toEqual({ type: 'ha', connected: true });
    fake.dropClients();
    await until(() => c.of('ha').some((m) => !m.connected), 3000);
    await c.req({ type: 'set', lightIds: ['light.porch_lantern', 'light.studio_desk'], brightness: 0.5 }).catch(() => {});
    await until(() => c.of('ha').at(-1)?.connected === true, 8000);
    expect(c.of('toast').filter((t) => t.kind === 'error')).toEqual([]);
  });

  it('persists settings, broadcasts them and applies them to the model', async () => {
    const other = await Client.open(app.port);
    await until(() => other.of('snapshot').length > 0);
    const r = await c.req({ type: 'settings', patch: { theme: 'night', roomOrder: ['porch'], lightIcons: { 'light.studio_desk': 'spot' }, rateLimits: { drivers: { 'ha-light': 250 } } } });
    expect(r.ok).toBe(true);
    await until(() => other.of('settings')[0]);
    expect(other.of('settings')[0]?.settings).toMatchObject({ theme: 'night', roomOrder: ['porch'] });
    const snap = await until(() => other.of('snapshot').find((s) => s.rooms[0]?.id === 'porch'));
    expect(snap.lights.find((l) => l.id === 'light.studio_desk')?.icon).toBe('spot');
    expect(await c.req({ type: 'settings', patch: { theme: 'purple' } })).toMatchObject({ ok: false });
    expect((await c.req({ type: 'wizardDone' })).ok).toBe(true);
    other.close();

    const file = JSON.parse(await readFile(path.join(dir, 'huey.json'), 'utf8'));
    expect(file.settings).toMatchObject({ theme: 'night', wizardDone: true, rateLimits: { drivers: { 'ha-light': 250 } } });

    // A restarted server reads them back.
    await app.close();
    app = await startHuey();
    await until(() => app.live.light('light.studio_desk'));
    const fresh = await Client.open(app.port);
    const hello = await until(() => fresh.of('hello')[0]);
    expect(hello).toMatchObject({ wizardDone: true, settings: { theme: 'night' } });
    fresh.close();
  });

  it('serves health and the SPA fallback, refuses other websocket paths', async () => {
    const health = await fetch(`http://127.0.0.1:${app.port}/api/health`);
    expect(await health.json()).toEqual({ ok: true, ha: true });
    expect((await fetch(`http://127.0.0.1:${app.port}/some/page`)).status).toBe(503); // no web build in the temp dir
    const ws = new WebSocket(`ws://127.0.0.1:${app.port}/elsewhere`);
    await expect(new Promise((r, j) => ws.once('open', r).once('error', j))).rejects.toBeTruthy();
  });
});
