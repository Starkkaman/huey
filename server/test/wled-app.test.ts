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
    expect(strip).toMatchObject({ driver: 'wled', kind: 'strip', caps: { colour: true, brightness: true, maxStops: 3 } });
    expect(strip.caps.effects).toContain('Rainbow');
    expect(strip.caps.palettes).toContain('* Color Gradient');
  });

  it('sends stops to the WLED JSON API', async () => {
    ws.send(JSON.stringify({ type: 'stops', id: 1, lightId: STRIP, stops: [[0, 1], [120, 1], [240, 1]] }));
    await until(() => msgs.find((m) => m.type === 'result' && m.id === 1));
    expect(msgs.find((m) => m.type === 'result' && m.id === 1)).toMatchObject({ ok: true });
    await until(() => fake.wled.state.seg[0]?.pal === 4);
    expect(fake.wled.state.seg[0]?.col).toEqual([[255, 0, 0], [0, 255, 0], [0, 0, 255]]);
    // A direct change asks for no transition: no tt (WLED's own default), as before 0.1.6.
    expect(fake.wled.tts.at(-1)).toBeUndefined();
  });

  it('drift fades a 3-stop strip with tt = transition × 10; bulbs keep their HA transition; drags send no tt', async () => {
    const BULB = 'light.kitchen_pendant_left';
    let id = 100;
    const req = async (msg: Record<string, unknown>) => {
      const n = ++id;
      ws.send(JSON.stringify({ ...msg, id: n }));
      return until(() => msgs.find((m) => m.type === 'result' && m.id === n));
    };
    expect(await req({ type: 'stops', lightId: STRIP, stops: [[0, 1], [120, 1], [240, 1]] })).toMatchObject({ ok: true });
    await until(() => fake.wled.state.seg[0]?.pal === 4);
    const posts = fake.wled.posts.length;
    const calls = fake.calls.length;
    const run = (await req({ type: 'effectStart', effect: 'drift', lightIds: [STRIP, BULB], params: { lapMin: 1, spread: 'together' } })) as { runId?: string };
    expect(run).toMatchObject({ ok: true });
    // Gap 2 s (the drift floor), transition 0.85 × 2 s = 1.7 s → tt 17 on Color Gradient col posts.
    await until(() => fake.wled.posts.slice(posts).length >= 2, 6000);
    const driftPosts = fake.wled.posts.slice(posts) as { tt?: number; seg: { col?: number[][]; pal?: number; frz?: boolean; i?: unknown }[] }[];
    for (const b of driftPosts) {
      expect(b.tt).toBe(17);
      expect(b.seg[0]).toMatchObject({ pal: 4, frz: false });
      expect(b.seg[0]?.col).toHaveLength(3);
      expect(b.seg[0]?.i).toBeUndefined();
    }
    // The bulb: HA light.turn_on with the same transition, as before.
    await until(() => fake.calls.slice(calls).some((c) => JSON.stringify(c.target).includes(BULB)));
    const bulbCall = fake.calls.slice(calls).find((c) => JSON.stringify(c.target).includes(BULB))!;
    expect(bulbCall).toMatchObject({ domain: 'light', service: 'turn_on', service_data: { transition: 1.7 } });
    expect(fake.calls.slice(calls).some((c) => JSON.stringify(c.target).includes(STRIP))).toBe(false);
    expect(await req({ type: 'effectStop', runId: run.runId })).toMatchObject({ ok: true });
    // A drag frame (setMany, no transition) goes straight to the strip: no tt.
    const before = fake.wled.posts.length;
    expect(await req({ type: 'setMany', items: [{ lightId: STRIP, stops: [[30, 1], [90, 1], [150, 1]] }] })).toMatchObject({ ok: true });
    await until(() => fake.wled.posts.length > before);
    expect(fake.wled.tts.slice(before)).toEqual([undefined]);
    expect(fake.wled.blackFrames).toEqual([]);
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
