// Engine end to end: fake HA (colour sources, artwork over HTTP) + fake WLED ⇄ Huey server ⇄ websocket client.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { DEMO_SPEAKER, startFakeHa, type FakeHa } from '../../test/fake-ha/src/index.js';
import { WLED_EFFECTS, WLED_PALETTES } from '../../test/fake-ha/src/wled.js';
import { startApp, type App } from '../src/app.js';
import { builtinRegistry, PRIORITY, WledDriver } from '../src/drivers/index.js';
import { hueDelta, rgbToHsv, type Rgb } from '../src/engine/colour.js';
import { haHttpBase } from '../src/engine/ha-http.js';
import type { EffectState, ServerMessage, Snapshot } from '../src/protocol.js';

const TOKEN = 'test-token';
const STRIP = 'light.tv_strip';
const LEFT = 'light.kitchen_pendant_left';
const RIGHT = 'light.kitchen_pendant_right';
const ARTWORK = `artwork:${DEMO_SPEAKER}`;
type AnyMsg = ServerMessage & Record<string, unknown>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => T | undefined | false, timeout = 5000): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(10);
  }
}

class Client {
  msgs: AnyMsg[] = [];
  private nextId = 1;
  constructor(private ws: WebSocket) {
    ws.on('message', (raw) => this.msgs.push(JSON.parse(String(raw)) as AnyMsg));
  }
  static async open(port: number) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`);
    const c = new Client(ws);
    await new Promise((r, j) => ws.once('open', r).once('error', j));
    await until(() => c.msgs.some((m) => m.type === 'snapshot'));
    return c;
  }
  last<T extends AnyMsg['type']>(type: T) {
    return this.msgs.filter((m) => m.type === type).at(-1) as Extract<AnyMsg, { type: T }> | undefined;
  }
  async req(msg: Record<string, unknown>) {
    const id = this.nextId++;
    this.ws.send(JSON.stringify({ ...msg, id }));
    return until(() => this.msgs.find((r) => r.type === 'result' && r.id === id) as Extract<AnyMsg, { type: 'result' }> | undefined);
  }
  close() {
    this.ws.close();
  }
}

const near = (a: Rgb, b: Rgb, tol: number) => a.every((x, i) => Math.abs(x - b[i]!) <= tol);
const hueOf = (fake: FakeHa, id: string) => (fake.getState(id)?.attributes.hs_color as [number, number] | undefined)?.[0];

describe('engine end to end', () => {
  let fake: FakeHa;
  let app: App;
  let dir: string;
  let c: Client;
  const startHuey = () => {
    const drivers = builtinRegistry();
    drivers.register(new WledDriver({ pollMs: 200, readBackMs: 50, retryMs: 300 }), PRIORITY.integration);
    return startApp({ port: 0, host: '127.0.0.1', haUrl: fake.url, haToken: TOKEN, webDir: dir, dataDir: dir, dev: true, drivers });
  };

  beforeAll(async () => {
    fake = await startFakeHa({ token: TOKEN, sources: true });
    dir = await mkdtemp(path.join(tmpdir(), 'huey-engine-'));
    app = await startHuey();
    await until(() => app.live.light(STRIP)?.kind === 'strip');
    c = await Client.open(app.port);
  });
  afterAll(async () => {
    c.close();
    await app.close();
    await fake.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('derives the HA HTTP base from the websocket URL', () => {
    expect(haHttpBase('ws://supervisor/core/websocket')).toBe('http://supervisor/core');
    expect(haHttpBase('ws://127.0.0.1:8124/api/websocket')).toBe('http://127.0.0.1:8124');
    expect(haHttpBase('wss://ha.example/api/websocket')).toBe('https://ha.example');
  });

  it('lists the colour sources in the snapshot', async () => {
    const snap = (await until(() => c.msgs.filter((m) => m.type === 'snapshot').map((m) => m as unknown as Snapshot).find((s) => s.sources.length === 2)))!;
    expect(snap.sources).toEqual([
      { id: 'sensor:sensor.demo_palette', name: 'Demo Palette', kind: 'sensor', entityId: 'sensor.demo_palette' },
      { id: ARTWORK, name: 'Living Room Speaker', kind: 'artwork', entityId: DEMO_SPEAKER },
    ]);
    // A rename in settings comes back as a new snapshot.
    expect((await c.req({ type: 'settings', patch: { sources: { [DEMO_SPEAKER]: { name: 'Speaker' } } } })).ok).toBe(true);
    await until(() => (c.last('snapshot') as unknown as Snapshot).sources.some((s) => s.name === 'Speaker'));
    expect((await c.req({ type: 'settings', patch: { sources: { [DEMO_SPEAKER]: null } } })).ok).toBe(true);
    expect((await c.req({ type: 'settings', patch: { sources: { 'not an id': {} } } })).ok).toBe(false);
  });

  it('syncs lights to the artwork palette (PNG, then JPEG) fetched through HA with the token', async () => {
    const r = await c.req({ type: 'effectStart', effect: 'sync', lightIds: [LEFT, RIGHT], params: { sourceId: ARTWORK, range: 'true', maxSat: 1, cap: 1, method: 'change', transitionS: 1, pauseWhenPaused: true } });
    expect(r.ok).toBe(true);
    await until(() => app.sources.palette(ARTWORK));
    const pal = app.sources.palette(ARTWORK)!;
    expect(near(pal.colours[0]!, [220, 40, 40], 6)).toBe(true);
    expect(near(pal.colours[1]!, [40, 60, 200], 6)).toBe(true);
    expect(near(pal.colours[2]!, [40, 180, 90], 6)).toBe(true);
    await until(() => Math.abs(hueDelta(hueOf(fake, LEFT) ?? 180, 0)) < 3 && Math.abs(hueDelta(hueOf(fake, RIGHT) ?? 0, rgbToHsv([40, 60, 200])[0])) < 3);
    expect(fake.pictureRequests).toEqual([`/api/media_player_proxy/${DEMO_SPEAKER}`]);

    fake.setPicture(DEMO_SPEAKER, [{ rgb: [240, 200, 30], share: 0.7 }, { rgb: [130, 40, 180], share: 0.3 }], 'jpeg');
    await until(() => Math.abs(hueDelta(hueOf(fake, LEFT) ?? 0, rgbToHsv([240, 200, 30])[0])) < 4);
    const jpg = app.sources.palette(ARTWORK)!;
    expect(near(jpg.colours[0]!, [240, 200, 30], 20)).toBe(true);
    expect(near(jpg.colours[1]!, [130, 40, 180], 20)).toBe(true);
    await c.req({ type: 'effectStop', runId: r.runId });
  });

  it('runs the strip twin natively and a native effect with a palette by name', async () => {
    const r = await c.req({ type: 'effectStart', effect: 'candle', lightIds: [LEFT, STRIP], params: { speed: 0.5, intensity: 1 } });
    const fire = WLED_EFFECTS.indexOf('Fire 2012');
    await until(() => fake.wled.posts.some((p) => JSON.stringify(p) === JSON.stringify({ seg: [{ id: 0, fx: fire, sx: 128, ix: 255, frz: false }] })));
    const n = await c.req({ type: 'effectStart', effect: 'native', lightIds: [STRIP], params: { fx: 'Rainbow', speed: 200, intensity: 90, palette: 'Lava' } });
    await until(() => fake.wled.posts.some((p) => JSON.stringify(p) === JSON.stringify({ seg: [{ id: 0, fx: WLED_EFFECTS.indexOf('Rainbow'), sx: 200, ix: 90, pal: WLED_PALETTES.indexOf('Lava'), frz: false }] })));
    expect((c.last('effects')!.effects as EffectState[]).find((e) => e.runId === n.runId)).toMatchObject({ effect: 'native', native: true, lightIds: [STRIP] });
    // The candle run kept its bulb.
    expect((c.last('effects')!.effects as EffectState[]).find((e) => e.runId === r.runId)?.lightIds).toEqual([LEFT]);
    await c.req({ type: 'effectStop', runId: r.runId });
    await c.req({ type: 'effectStop', runId: n.runId });
    // Unknown effects are refused.
    expect(await c.req({ type: 'effectStart', effect: 'disco', lightIds: [LEFT] })).toMatchObject({ ok: false, error: 'unknown effect: disco' });
  });

  it('a direct set takes a light out of a running effect: no more engine commands for it', async () => {
    const r = await c.req({ type: 'effectStart', effect: 'party', lightIds: [LEFT, RIGHT], params: { speed: 1 } });
    const calls = (id: string) => fake.calls.filter((x) => x.target.entity_id === id).length;
    await until(() => calls(LEFT) > 0 && calls(RIGHT) > 0);
    expect((await c.req({ type: 'set', lightIds: [LEFT], hs: [100, 0.5] })).ok).toBe(true);
    await until(() => hueOf(fake, LEFT) === 100); // the set went out (possibly after an engine command in flight)
    await sleep(100);
    const before = calls(LEFT);
    const right = calls(RIGHT);
    await until(() => calls(RIGHT) >= right + 2, 6000);
    expect(calls(LEFT)).toBe(before);
    expect(hueOf(fake, LEFT)).toBe(100);
    expect(c.last('effects')!.effects).toEqual([expect.objectContaining({ runId: r.runId, lightIds: [RIGHT] })]);
    await c.req({ type: 'power', lightIds: [RIGHT], on: false });
    await until(() => c.last('effects')!.effects.length === 0);
  });

  it('resumes running effects after a restart', async () => {
    const r = await c.req({ type: 'effectStart', effect: 'drift', lightIds: [RIGHT], params: { lapMin: 30, spread: 'together' } });
    const file = path.join(dir, 'huey.json');
    let saved: { effects: (EffectState & { startedAt: number })[] } = { effects: [] };
    for (let i = 0; i < 100 && !saved.effects.length; i++) {
      await sleep(20);
      saved = JSON.parse(await readFile(file, 'utf8').catch(() => '{"effects":[]}')) as typeof saved;
    }
    expect(saved.effects).toEqual([expect.objectContaining({ runId: r.runId, effect: 'drift', lightIds: [RIGHT], startedAt: expect.any(Number) })]);
    c.close();
    await app.close();
    const callsBefore = fake.calls.length;
    app = await startHuey();
    expect(app.effects.list().map((e) => e.runId)).toEqual([r.runId]);
    await until(() => fake.calls.slice(callsBefore).some((x) => x.target.entity_id === RIGHT && Array.isArray(x.service_data.hs_color)));
    c = await Client.open(app.port);
    expect((c.msgs.find((m) => m.type === 'snapshot') as unknown as Snapshot).effects.map((e) => e.runId)).toEqual([r.runId]);
    await c.req({ type: 'effectStop', runId: r.runId });
  });
});
