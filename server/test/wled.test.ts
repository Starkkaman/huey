// WLED driver against the fake WLED JSON API (test/fake-ha/src/wled.ts).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startFakeWled, WLED_PALETTE_FXDATA, type FakeWled, type FakeWledOptions } from '../../test/fake-ha/src/wled.js';
import type { DriverContext } from '../src/drivers/index.js';
import { fxDefaults, gradientColours, hsToRgb, rgbToHs, segmentOf, WledDriver, wledTt, type WledOptions } from '../src/drivers/wled.js';
import { wireKind } from '../src/live.js';
import { log } from '../src/log.js';
import type { Light } from '../src/model.js';
import type { Hs } from '../src/protocol.js';
import { FakeClock } from './fake-clock.js';

const MAC = '000000000000';
const RED: Hs = [0, 1];
const GREEN: Hs = [120, 1];
const BLUE: Hs = [240, 1];
const YELLOW: Hs = [60, 1];
const MAGENTA: Hs = [300, 1];

function strip(id: string, host: string, uniqueId: string | undefined = `${MAC}_0`, extra: Partial<Light> = {}): Light {
  return {
    id,
    name: id.replace('light.', ''),
    areaId: 'living_room',
    roomId: 'living_room',
    deviceId: 'dev_wled',
    platform: 'wled',
    configEntryId: 'entry_wled',
    kind: 'bulb',
    available: true,
    on: true,
    brightness: 128,
    hs: [24, 84],
    kelvin: null,
    colorMode: 'rgb',
    capabilities: { color: true, colorTemp: false, brightness: true },
    supportedFeatures: 0,
    wledHost: host,
    ...(uniqueId ? { uniqueId } : {}),
    ...extra,
  };
}

const fakes: FakeWled[] = [];
const drivers: WledDriver[] = [];
afterEach(async () => {
  for (const d of drivers.splice(0)) d.close();
  await Promise.all(fakes.splice(0).map((f) => f.close()));
});

async function setup(fakeOpts: FakeWledOptions = {}, lights?: (host: string) => Light[], opts: WledOptions = {}) {
  const fake = await startFakeWled(fakeOpts);
  fakes.push(fake);
  const all = lights ? lights(fake.host) : [strip('light.demo_strip', fake.host)];
  const byId = new Map(all.map((l) => [l.id, l]));
  const clock = new FakeClock();
  const driver = new WledDriver({ clock, ...opts });
  drivers.push(driver);
  const calls: { service: string; data: Record<string, unknown>; target: Record<string, unknown> }[] = [];
  const ctx: DriverContext = {
    light: (id) => byId.get(id),
    callService: async (_domain, service, data = {}, target = {}) => {
      calls.push({ service, data, target });
    },
    driverFor: () => driver,
    fetch,
    log,
  };
  const toasts: string[] = [];
  const stored = new Map<string, Hs[]>();
  const published: [string, Hs[]][] = [];
  let refreshes = 0;
  driver.bind(
    {
      toast: (text) => toasts.push(text),
      stopsOf: (id) => stored.get(id),
      publishStops: (id, stops) => {
        stored.set(id, stops);
        published.push([id, stops]);
      },
      refresh: () => refreshes++,
    },
    ctx,
  );
  for (const l of all) expect(driver.match(l, ctx)).toBe(true);
  return { fake, driver, ctx, clock, calls, toasts, stored, published, byId, refreshes: () => refreshes };
}

const lastPost = (fake: FakeWled) => fake.posts.at(-1);
/** The Palette effect, still and spread once over the strip (its /json/fxdata Size default). */
const STILL = { sx: 0, ix: 112, c1: 0, o1: false, o2: false, o3: false };
const FIVE: Hs[] = [RED, YELLOW, GREEN, BLUE, MAGENTA];

describe('wled driver: capabilities', () => {
  it('is a strip with effects and palettes once the host answered; 3 stops at most', async () => {
    const { fake, driver, ctx, byId, refreshes } = await setup();
    const l = byId.get('light.demo_strip')!;
    // Unknown host: a bulb until /json/info answers.
    expect(driver.caps(l, ctx).maxStops).toBeUndefined();
    expect(await driver.ready(fake.host)).toBe(true);
    expect(refreshes()).toBeGreaterThan(0);
    const caps = driver.caps(l, ctx);
    expect(caps).toMatchObject({ colour: true, white: false, brightness: true, maxStops: 3 });
    expect(wireKind(caps)).toBe('strip');
    expect(caps.effects).toContain('Rainbow');
    expect(caps.effects).not.toContain('RSVD');
    expect(caps.palettes).toContain('* Color Gradient');
    expect(driver.minIntervalMs).toBe(100);
    // Lists are cached: more caps() calls fetch nothing.
    const n = fake.requests.length;
    driver.caps(l, ctx);
    expect(fake.requests.length).toBe(n);
  });

  it('reports white for CCT strips; 3 stops on older firmware too', async () => {
    const { fake, driver, ctx, byId } = await setup({ ver: '0.13.3', cct: true });
    await driver.ready(fake.host);
    expect(driver.caps(byId.get('light.demo_strip')!, ctx)).toMatchObject({ white: true, maxStops: 3 });
  });

  it('does not match lights of other integrations or without a host', () => {
    const d = new WledDriver();
    const ctx = {} as DriverContext;
    expect(d.match(strip('light.a', '127.0.0.1:1'), ctx)).toBe(true);
    expect(d.match(strip('light.a', '127.0.0.1:1', undefined, { platform: 'hue' }), ctx)).toBe(false);
    expect(d.match(strip('light.a', '127.0.0.1:1', undefined, { wledHost: undefined }), ctx)).toBe(false);
  });
});

describe('wled driver: segment mapping', () => {
  it('maps segment lights by unique_id suffix; the main light is a master with several segments', async () => {
    const { fake, driver, ctx, byId } = await setup({ segments: 2 }, (host) => [
      strip('light.demo_strip', host, MAC, { capabilities: { color: false, colorTemp: false, brightness: true } }),
      strip('light.demo_strip_segment_0', host, `${MAC}_0`),
      strip('light.demo_strip_segment_1', host, `${MAC}_1`),
      strip('light.demo_strip_segment_5', host, `${MAC}_5`),
    ]);
    expect(segmentOf({ uniqueId: `${MAC}_12` })).toBe(12);
    expect(segmentOf({ uniqueId: MAC })).toBeUndefined();
    await driver.ready(fake.host);
    const caps = (id: string) => driver.caps(byId.get(id)!, ctx);
    expect(caps('light.demo_strip')).toEqual({ colour: false, white: false, brightness: true });
    expect(caps('light.demo_strip_segment_0').maxStops).toBe(3);
    expect(caps('light.demo_strip_segment_1').maxStops).toBe(3);
    expect(caps('light.demo_strip_segment_5').maxStops).toBeUndefined();
    await driver.apply({ lightId: 'light.demo_strip_segment_1', stops: [RED] }, ctx);
    expect(lastPost(fake)).toEqual({ seg: [{ id: 1, col: [[255, 0, 0]], pal: 0, fx: 0, frz: false }] });
    await expect(driver.apply({ lightId: 'light.demo_strip', stops: [RED] }, ctx)).rejects.toThrow('not supported');
  });

  it('treats the main light (or a light without unique_id) as the strip when there is one segment', async () => {
    const { fake, driver, ctx, byId } = await setup({}, (host) => [strip('light.main', host, MAC), strip('light.plain', host, undefined)]);
    await driver.ready(fake.host);
    expect(driver.caps(byId.get('light.main')!, ctx).maxStops).toBe(3);
    expect(driver.caps(byId.get('light.plain')!, ctx).maxStops).toBe(3);
    await driver.apply({ lightId: 'light.main', stops: [GREEN] }, ctx);
    expect(lastPost(fake)).toEqual({ seg: [{ id: 0, col: [[0, 255, 0]], pal: 0, fx: 0, frz: false }] });
  });
});

describe('wled driver: stops', () => {
  it('1 stop: solid colour, palette 0, effect 0 (frz: false: never left frozen)', async () => {
    const { fake, driver, ctx, calls } = await setup();
    // A transition the rate limiter filled in (a direct change): no tt, as before 0.1.6.
    await driver.apply({ lightId: 'light.demo_strip', stops: [RED], transition: 0.1, autoTransition: true }, ctx);
    expect(fake.posts).toEqual([{ seg: [{ id: 0, col: [[255, 0, 0]], pal: 0, fx: 0, frz: false }] }]);
    expect(calls).toEqual([]);
  });

  it('2–3 stops: segment colours + Color Gradient palette (by name) on the Palette effect', async () => {
    const { fake, driver, ctx } = await setup();
    await driver.apply({ lightId: 'light.demo_strip', stops: [RED, GREEN, BLUE] }, ctx);
    expect(lastPost(fake)).toEqual({ seg: [{ id: 0, col: [[255, 0, 0], [0, 255, 0], [0, 0, 255]], pal: 4, fx: 11, ...STILL, frz: false }] });
    await driver.apply({ lightId: 'light.demo_strip', stops: [RED, BLUE] }, ctx);
    expect(lastPost(fake)).toEqual({ seg: [{ id: 0, col: [[255, 0, 0], [128, 0, 128], [0, 0, 255]], pal: 4, fx: 11, ...STILL, frz: false }] });
  });

  it('looks the Color Gradient palette up by name', async () => {
    const { fake, driver, ctx } = await setup({ palettes: ['Default', 'Party', '* Colors 1&2', '* Color Gradient', 'Ocean'] });
    await driver.apply({ lightId: 'light.demo_strip', stops: [RED, GREEN, BLUE] }, ctx);
    expect(lastPost(fake)).toMatchObject({ seg: [{ id: 0, pal: 3 }] });
  });

  it('4–5 stops (an older client or store) are cut to the first 3: one Color Gradient post, no per-LED writes', async () => {
    const { fake, driver, ctx, toasts } = await setup({ ver: '16.0.1', leds: 44 });
    await driver.apply({ lightId: 'light.demo_strip', stops: FIVE }, ctx);
    expect(fake.posts).toEqual([{ seg: [{ id: 0, col: [[255, 0, 0], [255, 255, 0], [0, 255, 0]], pal: 4, fx: 11, ...STILL, frz: false }] }]);
    expect(fake.state.seg[0]?.frz).toBeFalsy();
    expect(toasts).toEqual([]);
  });

  it('a transition asked for fades with tt = round(seconds × 10); a filled-in one sends no tt', async () => {
    const { fake, driver, ctx } = await setup({ ver: '16.0.1', leds: 44 });
    const id = 'light.demo_strip';
    await driver.apply({ lightId: id, stops: [RED, GREEN, BLUE], transition: 1.7 }, ctx);
    expect(lastPost(fake)).toEqual({ tt: 17, seg: [{ id: 0, col: gradientColours([RED, GREEN, BLUE]), pal: 4, fx: 11, ...STILL, frz: false }] });
    await driver.apply({ lightId: id, stops: [GREEN], transition: 0.44 }, ctx);
    expect(lastPost(fake)).toEqual({ tt: 4, seg: [{ id: 0, col: [[0, 255, 0]], pal: 0, fx: 0, frz: false }] });
    await driver.apply({ lightId: id, stops: [RED, BLUE], transition: 0 }, ctx);
    expect(fake.tts.at(-1)).toBe(0);
    await driver.apply({ lightId: id, stops: [RED, BLUE], transition: 0.1, autoTransition: true }, ctx);
    await driver.apply({ lightId: id, stops: [BLUE] }, ctx);
    expect(fake.tts.slice(-2)).toEqual([undefined, undefined]);
    expect(wledTt({ transition: 1.25 })).toBe(13);
    expect(wledTt({ transition: 1e6 })).toBe(65535);
    expect(wledTt({})).toBeUndefined();
    expect(fake.blackFrames).toEqual([]);
  });

  it('3-stop drags are unchanged: Color Gradient colours only, no per-LED writes', async () => {
    const { fake, driver, ctx, clock } = await setup({ ver: '16.0.1', leds: 44 });
    const id = 'light.demo_strip';
    for (let h = 240; h >= 180; h -= 20) {
      await driver.apply({ lightId: id, stops: [RED, GREEN, [h, 1]], transition: 0.1, autoTransition: true }, ctx);
      expect(lastPost(fake)).toEqual({ seg: [{ id: 0, col: gradientColours([RED, GREEN, [h, 1]]), pal: 4, fx: 11, ...STILL, frz: false }] });
      await clock.advance(100);
    }
    await clock.advance(3000);
    expect(fake.posts).toHaveLength(4);
  });

  it('a segment left frozen (by 0.1.5 per-LED painting or someone else) recovers: frz: false with tt: 0', async () => {
    const { fake, driver, ctx, clock } = await setup({ ver: '16.0.1', leds: 44 });
    const id = 'light.demo_strip';
    const freeze = async () => {
      fake.state.seg[0]!.frz = true;
      await clock.advance(5000); // polls skip a host written to just now
      await driver.poll(); // the read-back sees it frozen
    };
    await driver.ready(fake.host);
    await freeze();
    // Even with a transition asked for: no effect blend from the frozen frame.
    await driver.apply({ lightId: id, stops: [RED, GREEN, BLUE], transition: 1.7 }, ctx);
    expect(lastPost(fake)).toEqual({ tt: 0, seg: [{ id: 0, col: gradientColours([RED, GREEN, BLUE]), pal: 4, fx: 11, ...STILL, frz: false }] });
    expect(fake.state.seg[0]?.frz).toBe(false);
    expect(fake.render(0)).toHaveLength(44);
    await freeze();
    await driver.apply({ lightId: id, stops: [GREEN] }, ctx);
    expect(lastPost(fake)).toEqual({ tt: 0, seg: [{ id: 0, col: [[0, 255, 0]], pal: 0, fx: 0, frz: false }] });
    expect(fake.render(0)).toEqual(Array.from({ length: 44 }, () => [0, 255, 0]));
    await freeze();
    await driver.nativeEffect(id, { fx: 'Rainbow', sx: 100 });
    expect(lastPost(fake)).toEqual({ tt: 0, seg: [{ id: 0, fx: 9, sx: 100, frz: false }] });
    expect(fake.state.seg[0]).toMatchObject({ frz: false, fx: 9 });
    // Not frozen any more: the command's own tt again.
    await driver.apply({ lightId: id, stops: [RED, BLUE], transition: 2 }, ctx);
    expect(lastPost(fake)).toEqual({ tt: 20, seg: [{ id: 0, col: gradientColours([RED, BLUE]), pal: 4, fx: 11, ...STILL, frz: false }] });
    expect(fake.blackFrames).toEqual([]);
  });

  it('unfreezes a segment frozen before this run, seen when the host loads', async () => {
    const { fake, driver, ctx } = await setup({ ver: '16.0.1', leds: 44 });
    fake.state.seg[0]!.frz = true;
    await driver.ready(fake.host);
    await driver.apply({ lightId: 'light.demo_strip', stops: [RED, GREEN] }, ctx);
    expect(lastPost(fake)).toMatchObject({ tt: 0, seg: [{ id: 0, pal: 4, frz: false }] });
    expect(fake.state.seg[0]?.frz).toBe(false);
  });
});

describe('wled driver: Palette effect', () => {
  it('the gradient payload keeps the Palette effect still: c1 0, o1–o3 off, Size from /json/fxdata', async () => {
    const { fake, driver, ctx } = await setup({ ver: '16.0.1' });
    await driver.apply({ lightId: 'light.demo_strip', stops: [RED, GREEN, BLUE] }, ctx);
    expect(lastPost(fake)).toMatchObject({ seg: [{ id: 0, pal: 4, fx: 11, sx: 0, ix: 112, c1: 0, o1: false, o2: false, o3: false }] });
    expect(fxDefaults(WLED_PALETTE_FXDATA)).toEqual({ ix: 112, c1: 0, o1: 1, o2: 0, o3: 1 });
    expect(fxDefaults('')).toEqual({});
  });
});

describe('wled driver: HA path and native effects', () => {
  it('sends colour, white, brightness and power through HA', async () => {
    const { fake, driver, ctx, calls } = await setup({ cct: true });
    await driver.ready(fake.host);
    const target = { entity_id: 'light.demo_strip' };
    await driver.apply({ lightId: 'light.demo_strip', hs: [200, 0.5], brightness: 0.4, transition: 0.1 }, ctx);
    await driver.apply({ lightId: 'light.demo_strip', kelvin: 2700 }, ctx);
    await driver.apply({ lightId: 'light.demo_strip', on: false }, ctx);
    // Stops win over hs; brightness still goes through HA.
    await driver.apply({ lightId: 'light.demo_strip', hs: [10, 1], brightness: 1, stops: [RED, BLUE] }, ctx);
    expect(calls).toEqual([
      { service: 'turn_on', data: { hs_color: [200, 50], brightness_pct: 40 }, target },
      { service: 'turn_on', data: { color_temp_kelvin: 2700 }, target },
      { service: 'turn_off', data: {}, target },
      { service: 'turn_on', data: { brightness_pct: 100 }, target },
    ]);
    expect(lastPost(fake)).toMatchObject({ seg: [{ id: 0, pal: 4 }] });
  });

  it('posts native effects by name or id', async () => {
    const { fake, driver } = await setup();
    await driver.nativeEffect('light.demo_strip', { fx: 'Rainbow', sx: 200.4, ix: 300, pal: 'Party' });
    expect(lastPost(fake)).toEqual({ seg: [{ id: 0, fx: 9, sx: 200, ix: 255, pal: 6, frz: false }] });
    await driver.nativeEffect('light.demo_strip', { fx: 2 });
    expect(lastPost(fake)).toEqual({ seg: [{ id: 0, fx: 2, frz: false }] });
    await expect(driver.nativeEffect('light.demo_strip', { fx: 'Nope' })).rejects.toThrow('unknown WLED effect');
  });
});

describe('wled driver: read-back', () => {
  it('reads stops from /json/state: solid, Color Gradient; other palettes leave the stored stops', async () => {
    const { fake, driver, stored, published } = await setup();
    const id = 'light.demo_strip';
    await driver.ready(fake.host);
    const seg = fake.state.seg[0]!;
    await driver.poll();
    expect(published).toEqual([[id, [rgbToHs([255, 120, 40])]]]);
    // Same colours again: nothing new.
    await driver.poll();
    expect(published).toHaveLength(1);
    Object.assign(seg, { fx: 11, pal: 4, col: [[255, 0, 0], [0, 255, 0], [0, 0, 255]] });
    await driver.poll();
    expect(stored.get(id)).toEqual([RED, GREEN, BLUE]);
    Object.assign(seg, { col: [[255, 0, 0], [128, 0, 128], [0, 0, 255]] });
    await driver.poll();
    expect(stored.get(id)).toEqual([RED, BLUE]);
    // Another palette or effect (also a custom palette an older Huey uploaded): stored stops stay.
    const n = published.length;
    for (const pal of [7, 200, 255]) {
      Object.assign(seg, { pal });
      await driver.poll();
    }
    expect(published).toHaveLength(n);
    expect(stored.get(id)).toEqual([RED, BLUE]);
  });

  it('a frozen segment reads back as the stored stops; frozen by someone else: its first colour, never black', async () => {
    const { fake, driver, stored, published } = await setup({ ver: '16.0.1', leds: 44 });
    const id = 'light.demo_strip';
    stored.set(id, [RED, GREEN, BLUE]);
    Object.assign(fake.state.seg[0]!, { frz: true, fx: 0 });
    await driver.ready(fake.host);
    await driver.poll();
    expect(published).toEqual([]);
    expect(stored.get(id)).toEqual([RED, GREEN, BLUE]);
    // No stops stored (someone else froze it): its first colour as one stop.
    stored.delete(id);
    Object.assign(fake.state.seg[0]!, { col: [[0, 0, 255], [0, 0, 0], [0, 0, 0]] });
    await driver.poll();
    expect(published).toEqual([[id, [BLUE]]]);
    // A black first colour reports nothing.
    stored.delete(id);
    Object.assign(fake.state.seg[0]!, { col: [[0, 0, 0], [0, 0, 0], [0, 0, 0]] });
    await driver.poll();
    expect(published).toHaveLength(1);
    expect(stored.get(id)).toBeUndefined();
  });

  it('reads back right after its own writes and skips equal stops', async () => {
    const { fake, driver, ctx, clock, stored, published } = await setup();
    const id = 'light.demo_strip';
    stored.set(id, [RED, GREEN, BLUE]);
    await driver.apply({ lightId: id, stops: [RED, GREEN, BLUE] }, ctx);
    const gets = () => fake.requests.filter((r) => r === 'GET /json/state').length;
    const before = gets();
    await clock.advance(300);
    await vi.waitFor(() => expect(gets()).toBe(before + 1));
    expect(published).toEqual([]);
    // Someone else changes the strip: the next read-back publishes it.
    Object.assign(fake.state.seg[0]!, { fx: 0, col: [[0, 0, 255], [0, 0, 0], [0, 0, 0]] });
    await driver.apply({ lightId: id, brightness: 0.5 }, ctx); // HA only: no read-back scheduled
    // Polls skip a host written to within half a poll interval (a drag may still be going on).
    await driver.poll();
    expect(published).toEqual([]);
    await clock.advance(2500);
    await driver.poll();
    expect(published).toEqual([[id, [BLUE]]]);
  });

  it('polls every 5 s only while a browser is connected', async () => {
    const { fake, driver, clock } = await setup();
    await driver.ready(fake.host);
    const gets = () => fake.requests.filter((r) => r === 'GET /json/state').length;
    const start = gets();
    await clock.advance(20000);
    expect(gets()).toBe(start);
    driver.setClients(1);
    await vi.waitFor(() => expect(gets()).toBe(start + 1)); // at once on the first client
    await clock.advance(5000);
    await vi.waitFor(() => expect(gets()).toBe(start + 2));
    await clock.advance(5000);
    await vi.waitFor(() => expect(gets()).toBe(start + 3));
    driver.setClients(0);
    await clock.advance(20000);
    await new Promise((r) => setTimeout(r, 50));
    expect(gets()).toBe(start + 3);
  });
});

describe('wled driver: unreachable host', () => {
  it('toasts once, drops maxStops until the host answers again', async () => {
    const { fake, driver, ctx, clock, byId, toasts, calls } = await setup({}, undefined, { retryMs: 10000 });
    const l = byId.get('light.demo_strip')!;
    await driver.ready(fake.host);
    expect(driver.caps(l, ctx).maxStops).toBe(3);
    fake.down = true;
    await driver.apply({ lightId: l.id, stops: [RED, GREEN] }, ctx);
    expect(toasts).toEqual(['demo_strip: WLED is not reachable']);
    expect(driver.caps(l, ctx)).toEqual({ colour: true, white: false, brightness: true });
    // More commands: no more toasts, HA still gets its part, nothing thrown.
    await driver.apply({ lightId: l.id, stops: [RED], brightness: 1 }, ctx);
    await driver.poll();
    expect(toasts).toHaveLength(1);
    expect(calls.at(-1)).toMatchObject({ service: 'turn_on', data: { brightness_pct: 100 } });
    await expect(driver.nativeEffect(l.id, { fx: 'Rainbow' })).rejects.toThrow('not reachable');
    // Back up: probed again after retryMs, lists reloaded.
    fake.down = false;
    await driver.poll();
    expect(driver.caps(l, ctx).maxStops).toBeUndefined();
    await clock.advance(10000);
    await driver.poll();
    expect(driver.caps(l, ctx).maxStops).toBe(3);
    await driver.apply({ lightId: l.id, stops: [RED] }, ctx);
    expect(lastPost(fake)).toMatchObject({ seg: [{ id: 0, pal: 0 }] });
    expect(toasts).toHaveLength(1);
  });

  it('a host that never answered is a bulb and toasted once', async () => {
    const { fake, driver, ctx, byId, toasts } = await setup();
    fake.down = true;
    const l = byId.get('light.demo_strip')!;
    expect(await driver.ready(fake.host)).toBe(false);
    expect(await driver.ready(fake.host)).toBe(false);
    expect(wireKind(driver.caps(l, ctx))).toBe('bulb');
    expect(toasts).toEqual(['demo_strip: WLED is not reachable']);
  });
});

describe('wled colour helpers', () => {
  it('round-trips hs and rgb', () => {
    expect(hsToRgb([0, 1])).toEqual([255, 0, 0]);
    expect(hsToRgb([240, 0.5])).toEqual([128, 128, 255]);
    expect(rgbToHs([255, 0, 0])).toEqual([0, 1]);
    expect(rgbToHs([0, 0, 0])).toEqual([0, 0]);
    expect(rgbToHs([128, 128, 255])).toEqual([240, 0.498]);
  });
});
