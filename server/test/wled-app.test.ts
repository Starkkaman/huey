// End to end: the WLED driver inside the Huey server, against the fake HA and its fake WLED.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { startFakeHa, type FakeHa } from '../../test/fake-ha/src/index.js';
import { startApp, type App } from '../src/app.js';
import { builtinRegistry, PRIORITY, WledDriver } from '../src/drivers/index.js';
import type { LightPatch, ServerMessage, Snapshot } from '../src/protocol.js';

const TOKEN = 'test-token';
const STRIP = 'light.tv_strip';
type AnyMsg = ServerMessage & Record<string, unknown>;

async function until<T>(fn: () => T | undefined | false, timeout = 4000): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('WLED strips end to end', () => {
  let fake: FakeHa;
  let app: App;
  let dir: string;
  let ws: WebSocket;
  const msgs: AnyMsg[] = [];
  const patches = () => msgs.filter((m) => m.type === 'lights').flatMap((m) => (m as unknown as { lights: LightPatch[] }).lights).filter((p) => p.id === STRIP);

  beforeAll(async () => {
    fake = await startFakeHa({ token: TOKEN });
    dir = await mkdtemp(path.join(tmpdir(), 'huey-wled-'));
    const drivers = builtinRegistry();
    drivers.register(new WledDriver({ pollMs: 200, readBackMs: 50, retryMs: 300 }), PRIORITY.integration);
    app = await startApp({ port: 0, host: '127.0.0.1', haUrl: fake.url, haToken: TOKEN, webDir: dir, dataDir: dir, dev: true, drivers });
    await until(() => app.live.light(STRIP)?.kind === 'strip');
    ws = new WebSocket(`ws://127.0.0.1:${app.port}/api/ws`);
    ws.on('message', (raw) => msgs.push(JSON.parse(String(raw)) as AnyMsg));
    await new Promise((r) => ws.once('open', r));
    await until(() => msgs.some((m) => m.type === 'snapshot'));
  });
  afterAll(async () => {
    ws.close();
    await app.close();
    await fake.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('shows the WLED light as a strip with effects and palettes', () => {
    const snap = msgs.find((m) => m.type === 'snapshot') as unknown as Snapshot;
    const strip = snap.lights.find((l) => l.id === STRIP)!;
    expect(strip).toMatchObject({ driver: 'wled', kind: 'strip', caps: { colour: true, brightness: true, maxStops: 5 } });
    expect(strip.caps.effects).toContain('Rainbow');
    expect(strip.caps.palettes).toContain('* Color Gradient');
  });

  it('sends stops to the WLED JSON API', async () => {
    ws.send(JSON.stringify({ type: 'stops', id: 1, lightId: STRIP, stops: [[0, 1], [120, 1], [240, 1]] }));
    await until(() => msgs.find((m) => m.type === 'result' && m.id === 1));
    expect(msgs.find((m) => m.type === 'result' && m.id === 1)).toMatchObject({ ok: true });
    await until(() => fake.wled.state.seg[0]?.pal === 4);
    expect(fake.wled.state.seg[0]?.col).toEqual([[255, 0, 0], [0, 255, 0], [0, 0, 255]]);
  });

  it('publishes stops read back from the strip as light patches', async () => {
    Object.assign(fake.wled.state.seg[0]!, { fx: 0, pal: 0, col: [[0, 0, 255], [0, 0, 0], [0, 0, 0]] });
    await until(() => patches().some((p) => JSON.stringify(p.stops) === JSON.stringify([[240, 1]])));
    expect(app.store.data.stops[STRIP]).toEqual([[240, 1]]);
  });

  it('toasts an unreachable strip once, shows it as a bulb, and recovers', async () => {
    fake.wled.down = true;
    await until(() => patches().some((p) => p.kind === 'bulb'));
    await new Promise((r) => setTimeout(r, 600));
    const toasts = msgs.filter((m) => m.type === 'toast' && String(m.text).includes('not reachable'));
    expect(toasts).toHaveLength(1);
    expect(app.live.light(STRIP)?.caps.maxStops).toBeUndefined();
    fake.wled.down = false;
    await until(() => app.live.light(STRIP)?.kind === 'strip');
    // The live model flips first; the hub sends its patch on the next batch (≤ 10/s), so wait for the browser side.
    // A later patch may carry only stops (read-back), so look at the last one that carries a kind.
    const lastKind = () => patches().filter((p) => p.kind !== undefined).at(-1)?.kind;
    await until(() => lastKind() === 'strip');
    expect(lastKind()).toBe('strip');
  });
});
