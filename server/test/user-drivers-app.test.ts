// User drivers end to end: example drivers loaded from a folder, fake HA with the ESPHome "Demo Pixels" strip,
// status in hello/settings, driversReload.
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { startFakeHa, type FakeHa } from '../../test/fake-ha/src/index.js';
import { startApp, type App } from '../src/app.js';
import type { DriverStatus, Light, ServerMessage } from '../src/protocol.js';

const TOKEN = 'test-token';
const PIXELS = 'light.demo_pixels';
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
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
  msgs: AnyMsg[] = [];
  private nextId = 1;
  constructor(private ws: WebSocket) {
    ws.on('message', (raw) => this.msgs.push(JSON.parse(String(raw)) as AnyMsg));
  }
  static async open(port: number) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`);
    const c = new Client(ws);
    await new Promise((r, j) => ws.once('open', r).once('error', j));
    return c;
  }
  of<T extends AnyMsg['type']>(type: T) {
    return this.msgs.filter((m) => m.type === type) as Extract<AnyMsg, { type: T }>[];
  }
  async req(msg: Record<string, unknown>) {
    const id = this.nextId++;
    this.ws.send(JSON.stringify({ ...msg, id }));
    return until(() => this.of('result').find((r) => r.id === id), 4000);
  }
  close() {
    this.ws.close();
  }
}

describe('user drivers against the fake HA', () => {
  let fake: FakeHa;
  let app: App;
  let dir: string;
  let drivers: string;
  let c: Client;

  beforeAll(async () => {
    fake = await startFakeHa({ token: TOKEN, pixels: true });
    await mkdir(path.join(ROOT, '.dev-data/test-tmp'), { recursive: true });
    dir = await mkdtemp(path.join(ROOT, '.dev-data/test-tmp/app-'));
    drivers = path.join(dir, 'drivers');
    await mkdir(drivers);
    await copyFile(path.join(ROOT, 'examples/drivers/esphome-pixels.yaml'), path.join(drivers, 'esphome-pixels.yaml'));
    await writeFile(path.join(drivers, 'broken.yaml'), 'id: broken\nmatch: {}\n');
    app = await startApp({ port: 0, host: '127.0.0.1', haUrl: fake.url, haToken: TOKEN, webDir: dir, dataDir: dir, dev: true, driversDir: drivers });
    await until(() => app.live.light(PIXELS)?.driver === 'esphome-pixels');
    c = await Client.open(app.port);
    await until(() => c.of('snapshot').length > 0);
  });
  afterAll(async () => {
    c.close();
    await app.close();
    await fake.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('reports driver status in hello and claims the strip', () => {
    const hello = c.of('hello')[0]!;
    expect(hello.drivers).toEqual([
      { id: 'broken', file: 'broken.yaml', ok: false, error: expect.stringMatching(/match: needs at least one/), lights: [] },
      { id: 'esphome-pixels', file: 'esphome-pixels.yaml', ok: true, lights: [PIXELS] },
    ] satisfies DriverStatus[]);
    const light = c.of('snapshot')[0]!.lights.find((l: Light) => l.id === PIXELS)!;
    expect(light).toMatchObject({ driver: 'esphome-pixels', kind: 'strip', caps: { colour: true, white: false, maxStops: 5, effects: ['Rainbow', 'Twinkle'] } });
  });

  it('sends gradients through the ESPHome action and colours through light.turn_on', async () => {
    fake.calls.length = 0;
    expect((await c.req({ type: 'stops', lightId: PIXELS, stops: [[0, 1], [240, 1]] })).ok).toBe(true);
    await until(() => fake.calls.length >= 1);
    expect(fake.calls[0]).toMatchObject({ domain: 'esphome', service: 'demo_pixels_set_gradient', service_data: { colors: ['#ff0000', '#0000ff'] } });
    await sleep(200);
    fake.calls.length = 0;
    expect((await c.req({ type: 'set', lightIds: [PIXELS], hs: [120, 1], brightness: 0.5, transition: 1 })).ok).toBe(true);
    await until(() => fake.calls.length >= 1);
    expect(fake.calls[0]).toMatchObject({
      domain: 'light',
      service: 'turn_on',
      service_data: { entity_id: PIXELS, effect: 'None', hs_color: [120, 100], brightness_pct: 50, transition: 1 },
    });
  });

  it('driversReload picks up a new file and broadcasts the status', async () => {
    await writeFile(
      path.join(drivers, '00-mqtt.yaml'),
      'id: mqtt-test\nmatch: { entities: [light.demo_pixels] }\nactions:\n  set_colour: { mqtt: { topic: "pixels/{{ object_id }}/set", payload: { rgb: "{{ rgb }}" } } }\n',
    );
    c.msgs.length = 0;
    expect((await c.req({ type: 'driversReload' })).ok).toBe(true);
    const settings = await until(() => c.of('settings').at(-1));
    expect(settings.drivers.map((d: DriverStatus) => [d.id, d.ok, d.lights])).toEqual([
      ['mqtt-test', true, [PIXELS]],
      ['broken', false, []],
      ['esphome-pixels', true, []],
    ]);
    await until(() => c.of('lights').some((m) => m.lights.some((p) => p.id === PIXELS && p.driver === 'mqtt-test')));
    await sleep(200);
    fake.calls.length = 0;
    expect((await c.req({ type: 'set', lightIds: [PIXELS], hs: [0, 1] })).ok).toBe(true);
    await until(() => fake.calls.length >= 1);
    expect(fake.calls[0]).toMatchObject({ domain: 'mqtt', service: 'publish', service_data: { topic: 'pixels/demo_pixels/set', payload: '{"rgb":[255,0,0]}' } });
  });
});
