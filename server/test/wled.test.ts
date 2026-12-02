// WLED driver against the fake WLED JSON API (test/fake-ha/src/wled.ts).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { paintLeds, startFakeWled, WLED_PALETTE_FXDATA, type FakeWled, type FakeWledOptions } from '../../test/fake-ha/src/wled.js';
import type { DriverContext } from '../src/drivers/index.js';
import { FALLBACK_TOAST, fxDefaults, gradientColours, hsToRgb, ledPosts, perLedColours, rgbToHs, segmentOf, WledDriver, type Rgb, type WledOptions } from '../src/drivers/wled.js';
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
const isPaint = (b: unknown) => Array.isArray((b as { seg?: { i?: unknown }[] }).seg?.[0]?.i);
/** A per-LED post and nothing else: {tt: 0, seg: [{id, i}]}. */
const PAINT = { tt: 0, seg: [{ id: 0, i: expect.any(Array) }] };
const FIVE: Hs[] = [RED, YELLOW, GREEN, BLUE, MAGENTA];
/** Requests that would write the controller's flash or look up custom palettes (none since 0.1.5). */
const paletteRequests = (fake: FakeWled) => fake.requests.filter((r) => r === 'POST /upload' || r.startsWith('GET /json/palx') || r.includes('palette0'));
/** LEDs a per-LED post paints on a black segment of `count` LEDs. */
function painted(body: unknown, count: number): number[][] {
  const leds = Array.from({ length: count }, () => [0, 0, 0]);
  paintLeds(leds, (body as { seg: { i: unknown[] }[] }).seg[0]!.i);
  return leds;
}
const nearRgb = (a: number[], b: number[], tol = 8) => a.every((x, i) => Math.abs(x - b[i]!) <= tol);

describe('wled driver: capabilities', () => {
  it('is a strip with effects and palettes once the host answered; 5 stops on 0.14+', async () => {
    const { fake, driver, ctx, byId, refreshes } = await setup();
    const l = byId.get('light.demo_strip')!;
    // Unknown host: a bulb until /json/info answers.
    expect(driver.caps(l, ctx).maxStops).toBeUndefined();
    expect(await driver.ready(fake.host)).toBe(true);
    expect(refreshes()).toBeGreaterThan(0);
    const caps = driver.caps(l, ctx);
    expect(caps).toMatchObject({ colour: true, white: false, brightness: true, maxStops: 5 });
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

  it('reports white for CCT strips and 3 stops before 0.14', async () => {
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
    expect(caps('light.demo_strip_segment_0').maxStops).toBe(5);
    expect(caps('light.demo_strip_segment_1').maxStops).toBe(5);
    expect(caps('light.demo_strip_segment_5').maxStops).toBeUndefined();
    await driver.apply({ lightId: 'light.demo_strip_segment_1', stops: [RED] }, ctx);
    expect(lastPost(fake)).toEqual({ seg: [{ id: 1, col: [[255, 0, 0]], pal: 0, fx: 0, frz: false }] });
    await expect(driver.apply({ lightId: 'light.demo_strip', stops: [RED] }, ctx)).rejects.toThrow('not supported');
  });

  it('treats the main light (or a light without unique_id) as the strip when there is one segment', async () => {
    const { fake, driver, ctx, byId } = await setup({}, (host) => [strip('light.main', host, MAC), strip('light.plain', host, undefined)]);
    await driver.ready(fake.host);
    expect(driver.caps(byId.get('light.main')!, ctx).maxStops).toBe(5);
    expect(driver.caps(byId.get('light.plain')!, ctx).maxStops).toBe(5);
    await driver.apply({ lightId: 'light.main', stops: [GREEN] }, ctx);
    expect(lastPost(fake)).toEqual({ seg: [{ id: 0, col: [[0, 255, 0]], pal: 0, fx: 0, frz: false }] });
  });
});

describe('wled driver: stops', () => {
  it('1 stop: solid colour, palette 0, effect 0 (frz: false: never left frozen)', async () => {
    const { fake, driver, ctx, calls } = await setup();
    await driver.apply({ lightId: 'light.demo_strip', stops: [RED], transition: 0.1 }, ctx);
    expect(fake.posts).toEqual([{ seg: [{ id: 0, col: [[255, 0, 0]], pal: 0, fx: 0, frz: false }] }]);
    expect(calls).toEqual([]);
  });

  it('2–3 stops: segment colours + Color Gradient palette (by name) on the Palette effect', async () => {
    const { fake, driver, ctx } = await setup();
    await driver.apply({ lightId: 'light.demo_strip', stops: [RED, GREEN, BLUE] }, ctx);
    expect(lastPost(fake)).toEqual({ seg: [{ id: 0, col: [[255, 0, 0], [0, 255, 0], [0, 0, 255]], pal: 4, fx: 11, ...STILL, frz: false }] });
    await driver.apply({ lightId: 'light.demo_strip', stops: [RED, BLUE] }, ctx);
    expect(lastPost(fake)).toEqual({ seg: [{ id: 0, col: [[255, 0, 0], [128, 0, 128], [0, 0, 255]], pal: 4, fx: 11, ...STILL, frz: false }] });
    expect(fake.uploads).toEqual([]);
  });

  it('looks the Color Gradient palette up by name', async () => {
    const { fake, driver, ctx } = await setup({ palettes: ['Default', 'Party', '* Colors 1&2', '* Color Gradient', 'Ocean'] });
    await driver.apply({ lightId: 'light.demo_strip', stops: [RED, GREEN, BLUE] }, ctx);
    expect(lastPost(fake)).toMatchObject({ seg: [{ id: 0, pal: 3 }] });
  });

  it('4–5 stops: every LED painted in one "i" post, the final state: no upload, no palette, no fx post', async () => {
    const { fake, driver, ctx, clock } = await setup();
    await driver.apply({ lightId: 'light.demo_strip', stops: FIVE }, ctx);
    expect(fake.posts).toEqual([PAINT]);
    expect(painted(fake.posts[0], 60)).toEqual(perLedColours(FIVE, 60));
    expect(fake.state.seg[0]).toMatchObject({ frz: true, fx: 0 });
    expect(fake.render(0)).toEqual(perLedColours(FIVE, 60));
    expect(fake.blackFrames).toEqual([]);
    // Nothing follows: no upload, no select, no palette lookup.
    await clock.advance(5000);
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.posts).toHaveLength(1);
    expect(fake.uploads).toEqual([]);
    expect(paletteRequests(fake)).toEqual([]);
  });

  it('falls back to 3 stops (with one toast) when the firmware has no custom palettes', async () => {
    const { fake, driver, ctx, toasts } = await setup({ ver: '0.13.3' });
    await driver.apply({ lightId: 'light.demo_strip', stops: FIVE }, ctx);
    await driver.apply({ lightId: 'light.demo_strip', stops: [RED, YELLOW, GREEN, BLUE] }, ctx);
    expect(fake.posts.some(isPaint)).toBe(false);
    expect(lastPost(fake)).toEqual({ seg: [{ id: 0, col: [[255, 0, 0], [255, 255, 0], [0, 255, 0]], pal: 4, fx: 11, ...STILL, frz: false }] });
    expect(toasts).toEqual([FALLBACK_TOAST]);
  });

  it('without per-LED writes (no info.ver) a strip offers 3 stops and 4–5 fall back to 3', async () => {
    const { fake, driver, ctx, byId, toasts } = await setup();
    ctx.fetch = async (url: string | URL | Request, init?: RequestInit) => {
      if (!String(url).endsWith('/json/info')) return fetch(url, init);
      const info = (await (await fetch(url, init)).json()) as Record<string, unknown>;
      delete info.ver;
      return new Response(JSON.stringify(info));
    };
    await driver.ready(fake.host);
    expect(driver.caps(byId.get('light.demo_strip')!, ctx).maxStops).toBe(3);
    await driver.apply({ lightId: 'light.demo_strip', stops: FIVE }, ctx);
    expect(lastPost(fake)).toEqual({ seg: [{ id: 0, col: [[255, 0, 0], [255, 255, 0], [0, 255, 0]], pal: 4, fx: 11, ...STILL, frz: false }] });
    expect(fake.posts.some(isPaint)).toBe(false);
    expect(paletteRequests(fake)).toEqual([]);
    expect(toasts).toEqual([FALLBACK_TOAST]);
  });

  it('a 5-stop drag (44 LEDs) sends only "i" posts; the last painted frame is the final stops', async () => {
    const { fake, driver, ctx, clock } = await setup({ ver: '16.0.1', leds: 44, gradient: true });
    const id = 'light.demo_strip';
    await driver.ready(fake.host);
    const drags: Hs[][] = [];
    for (let h = 240; h >= 160; h -= 10) {
      const stops: Hs[] = [RED, YELLOW, GREEN, [h, 1], MAGENTA];
      drags.push(stops);
      await driver.apply({ lightId: id, stops }, ctx);
      await clock.advance(100);
      expect(fake.state.seg[0]).toMatchObject({ frz: true });
    }
    const final = drags.at(-1)!;
    // Settle time passes: nothing more is sent.
    await clock.advance(5000);
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.posts).toHaveLength(drags.length);
    fake.posts.forEach((body, n) => {
      expect(body).toEqual(PAINT);
      const leds = painted(body, 44);
      const stops = drags[n]!;
      expect(leds).toEqual(perLedColours(stops, 44));
      // Each stop's colour sits at k / 4 of the strip.
      stops.forEach((s, k) => expect(nearRgb(leds[Math.round((k * 43) / 4)]!, hsToRgb(s), 12)).toBe(true));
    });
    expect(rgbToHs(painted(fake.posts.at(-1), 44)[32]! as Rgb)[0]).toBeCloseTo(160, -1);
    expect(fake.tts).toEqual(drags.map(() => 0));
    expect(fake.uploads).toEqual([]);
    expect(paletteRequests(fake)).toEqual([]);
    expect(fake.blackFrames).toEqual([]);
    // The strip ends frozen on the last frame, which is the final stops' interpolation.
    expect(fake.state.seg[0]?.frz).toBe(true);
    expect(fake.render(0)).toEqual(perLedColours(final, 44));
  });

  it('writes to one host stay in call order (a slow "i" post is not overtaken)', async () => {
    const { fake, driver, ctx } = await setup({ ver: '16.0.1', leds: 44 });
    await driver.ready(fake.host);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let hold = true;
    ctx.fetch = async (url: string | URL | Request, init?: RequestInit) => {
      if (hold && init?.method === 'POST' && String(init.body).includes('"i"')) {
        hold = false;
        await gate;
      }
      return fetch(url, init);
    };
    const first = driver.apply({ lightId: 'light.demo_strip', stops: FIVE }, ctx);
    const later: Hs[] = [RED, YELLOW, GREEN, [200, 1], MAGENTA];
    const second = driver.apply({ lightId: 'light.demo_strip', stops: later }, ctx);
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.posts).toEqual([]);
    release();
    await Promise.all([first, second]);
    expect(fake.posts).toEqual([PAINT, PAINT]);
    expect(fake.render(0)).toEqual(perLedColours(later, 44));
  });

  it('3-stop drags are unchanged: Color Gradient colours only, no per-LED writes, no upload', async () => {
    const { fake, driver, ctx, clock } = await setup({ ver: '16.0.1', leds: 44 });
    const id = 'light.demo_strip';
    for (let h = 240; h >= 180; h -= 20) {
      await driver.apply({ lightId: id, stops: [RED, GREEN, [h, 1]] }, ctx);
      expect(lastPost(fake)).toEqual({ seg: [{ id: 0, col: gradientColours([RED, GREEN, [h, 1]]), pal: 4, fx: 11, ...STILL, frz: false }] });
      await clock.advance(100);
    }
    await clock.advance(3000);
    expect(fake.posts).toHaveLength(4);
    expect(fake.uploads).toEqual([]);
  });

  it('leaving painted mode unfreezes in the same post: 3 stops, a solid colour, a native effect', async () => {
    const { fake, driver, ctx } = await setup({ ver: '16.0.1', leds: 44 });
    const id = 'light.demo_strip';
    const paint = async () => {
      await driver.apply({ lightId: id, stops: FIVE }, ctx);
      expect(lastPost(fake)).toEqual(PAINT);
      expect(fake.state.seg[0]?.frz).toBe(true);
    };
    await paint();
    await driver.apply({ lightId: id, stops: [RED, GREEN, BLUE] }, ctx);
    expect(lastPost(fake)).toEqual({ tt: 0, seg: [{ id: 0, col: gradientColours([RED, GREEN, BLUE]), pal: 4, fx: 11, ...STILL, frz: false }] });
    expect(fake.state.seg[0]?.frz).toBe(false);
    const leds = fake.render(0)!;
    expect(leds.map((c, j) => nearRgb(c, perLedColours([RED, GREEN, BLUE], 44)[j]!, 3))).toEqual(leds.map(() => true));
    await paint();
    await driver.apply({ lightId: id, stops: [GREEN] }, ctx);
    expect(lastPost(fake)).toEqual({ tt: 0, seg: [{ id: 0, col: [[0, 255, 0]], pal: 0, fx: 0, frz: false }] });
    expect(fake.state.seg[0]?.frz).toBe(false);
    expect(fake.render(0)).toEqual(Array.from({ length: 44 }, () => [0, 255, 0]));
    await paint();
    await driver.nativeEffect(id, { fx: 'Rainbow', sx: 100 });
    expect(lastPost(fake)).toEqual({ tt: 0, seg: [{ id: 0, fx: 9, sx: 100, frz: false }] });
    expect(fake.state.seg[0]).toMatchObject({ frz: false, fx: 9 });
    // Not frozen any more: the next 1–3 stop write needs no tt.
    await driver.apply({ lightId: id, stops: [RED, BLUE] }, ctx);
    expect(lastPost(fake)).toEqual({ seg: [{ id: 0, col: gradientColours([RED, BLUE]), pal: 4, fx: 11, ...STILL, frz: false }] });
    expect(fake.blackFrames).toEqual([]);
  });

  it('unfreezes a segment frozen before this run (or by someone else)', async () => {
    const { fake, driver, ctx } = await setup({ ver: '16.0.1', leds: 44 });
    fake.state.seg[0]!.frz = true;
    await driver.ready(fake.host);
    await driver.apply({ lightId: 'light.demo_strip', stops: [RED, GREEN] }, ctx);
    expect(lastPost(fake)).toMatchObject({ tt: 0, seg: [{ id: 0, pal: 4, frz: false }] });
    expect(fake.state.seg[0]?.frz).toBe(false);
  });

  it('no black flash on a long segment: the first "i" post paints from LED 0, the rest follows at once', async () => {
    const { fake, driver, ctx, clock } = await setup({ ver: '16.0.1', leds: 300, gradient: true });
    await driver.ready(fake.host);
    await driver.apply({ lightId: 'light.demo_strip', stops: FIVE }, ctx);
    expect(fake.posts.map(isPaint)).toEqual([true, true]);
    expect(fake.posts.every((b) => (b as { tt?: number }).tt === 0)).toBe(true);
    // Only LEDs past the first post's 256 wait (one post) on WLED's first-freeze black.
    expect(fake.blackFrames).toEqual([{ post: 0, seg: 0, reason: 'unpainted' }]);
    expect(fake.render(0)).toEqual(perLedColours(FIVE, 300));
    await clock.advance(5000);
    expect(fake.posts).toHaveLength(2);
    expect(fake.blackFrames).toHaveLength(1);
  });

  it('per-LED posts: hex colours, runs as ranges, long segments split with a start index', () => {
    const red: Rgb = [255, 0, 0];
    const blue: Rgb = [0, 0, 255];
    expect(ledPosts(1, [red, blue, blue, blue, red])).toEqual([{ tt: 0, seg: [{ id: 1, i: ['FF0000', 1, 4, '0000FF', 'FF0000'] }] }]);
    const long = ledPosts(0, Array.from({ length: 300 }, (_, j): Rgb => [j % 2 ? 255 : 0, 0, 0]));
    expect(long).toHaveLength(2);
    const leds = Array.from({ length: 300 }, () => [9, 9, 9]);
    for (const b of long) paintLeds(leds, (b as { seg: { i: unknown[] }[] }).seg[0]!.i);
    expect(leds.every((c, j) => c[0] === (j % 2 ? 255 : 0))).toBe(true);
    const runs = ledPosts(0, Array.from({ length: 300 }, (): Rgb => red));
    expect(runs.map((b) => (b as { seg: { i: unknown[] }[] }).seg[0]!.i)).toEqual([[0, 256, 'FF0000'], [256, 300, 'FF0000']]);
    expect(perLedColours([RED, BLUE], 3)).toEqual([[255, 0, 0], [128, 0, 128], [0, 0, 255]]);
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
    expect(paletteRequests(fake)).toEqual([]);
  });

  it('a frozen segment reads back as the stored stops; painted by someone else: its first colour, never black', async () => {
    const { fake, driver, ctx, clock, stored, published } = await setup({ ver: '16.0.1', leds: 44 });
    const id = 'light.demo_strip';
    stored.set(id, FIVE);
    await driver.apply({ lightId: id, stops: FIVE }, ctx);
    await clock.advance(300);
    await vi.waitFor(() => expect(fake.requests.filter((r) => r === 'GET /json/state').length).toBe(2));
    await clock.advance(5000);
    await driver.poll();
    expect(fake.state.seg[0]).toMatchObject({ frz: true, fx: 0 });
    expect(published).toEqual([]);
    expect(stored.get(id)).toEqual(FIVE);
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
    expect(driver.caps(l, ctx).maxStops).toBe(5);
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
    expect(driver.caps(l, ctx).maxStops).toBe(5);
    await driver.apply({ lightId: l.id, stops: [RED] }, ctx);
    expect(lastPost(fake)).toMatchObject({ seg: [{ id: 0, pal: 0 }] });
    expect(toasts).toHaveLength(1);
  });

  it('repaints a 4–5 stop gradient once when the host reconnects on and unfrozen (WLED forgot it)', async () => {
    const { fake, driver, ctx, clock, stored, published } = await setup({ ver: '16.0.1', leds: 44 }, undefined, { retryMs: 10000 });
    const id = 'light.demo_strip';
    stored.set(id, FIVE);
    await driver.apply({ lightId: id, stops: FIVE }, ctx);
    expect(fake.render(0)).toEqual(perLedColours(FIVE, 44));
    // Power loss: unreachable, then back on its start state (solid, not frozen).
    fake.down = true;
    await clock.advance(5000);
    await driver.poll();
    fake.restart();
    fake.down = false;
    expect(fake.state.seg[0]?.frz).toBeFalsy();
    const before = fake.posts.length;
    await clock.advance(10000);
    await driver.poll();
    expect(fake.posts.slice(before)).toEqual([PAINT]);
    expect(fake.state.seg[0]?.frz).toBe(true);
    expect(fake.render(0)).toEqual(perLedColours(FIVE, 44));
    // Read-backs keep the stored stops and paint nothing more.
    await clock.advance(5000);
    await driver.poll();
    await clock.advance(5000);
    await driver.poll();
    expect(fake.posts.slice(before)).toHaveLength(1);
    expect(published).toEqual([]);
    expect(paletteRequests(fake)).toEqual([]);
  });

  it('reconnect: no repaint for a strip that is off, frozen, or on 1–3 stops', async () => {
    const { fake, driver, clock, stored } = await setup({ ver: '16.0.1', leds: 44, segments: 3 }, (host) => [0, 1, 2].map((n) => strip(`light.seg_${n}`, host, `${MAC}_${n}`)));
    await driver.ready(fake.host);
    stored.set('light.seg_0', FIVE);
    stored.set('light.seg_1', FIVE);
    stored.set('light.seg_2', [RED, GREEN, BLUE]);
    fake.down = true;
    await clock.advance(5000);
    await driver.poll();
    fake.down = false;
    fake.state.seg[0]!.on = false;
    fake.state.seg[1]!.frz = true;
    const before = fake.posts.length;
    await clock.advance(10000);
    await driver.poll();
    expect(fake.posts.slice(before)).toEqual([]);
  });

  it('a restart the poll did not see (uptime): repaints once; unfrozen by someone else: left alone', async () => {
    const { fake, driver, ctx, clock, stored, published } = await setup({ ver: '16.0.1', leds: 44 });
    const id = 'light.demo_strip';
    stored.set(id, FIVE);
    await driver.apply({ lightId: id, stops: FIVE }, ctx);
    await clock.advance(10000);
    await vi.waitFor(() => expect(fake.requests.filter((r) => r === 'GET /json/state').length).toBe(2));
    fake.restart();
    const before = fake.posts.length;
    await driver.poll();
    expect(fake.posts.slice(before)).toEqual([PAINT]);
    expect(published).toEqual([]);
    expect(fake.render(0)).toEqual(perLedColours(FIVE, 44));
    // Someone unfreezes it later (no restart): not repainted; the read-back reports what it shows.
    fake.uptime = 86400;
    await clock.advance(10000);
    Object.assign(fake.state.seg[0]!, { frz: false, fx: 0, col: [[0, 0, 255], [0, 0, 0], [0, 0, 0]] });
    await driver.poll();
    expect(fake.posts.slice(before)).toHaveLength(1);
    expect(published).toEqual([[id, [BLUE]]]);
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
