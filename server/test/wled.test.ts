// WLED driver against the fake WLED JSON API (test/fake-ha/src/wled.ts).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { paintLeds, startFakeWled, WLED_PALETTE_FXDATA, type FakeWled, type FakeWledOptions } from '../../test/fake-ha/src/wled.js';
import type { DriverContext } from '../src/drivers/index.js';
import { FALLBACK_TOAST, fxDefaults, gradientColours, hsToRgb, ledPosts, paletteFile, perLedColours, rgbToHs, segmentOf, WledDriver, type Rgb, type WledOptions } from '../src/drivers/wled.js';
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
const isSelect = (b: unknown) => (b as { v?: boolean }).v === true;
const isPreview = (b: unknown) => Array.isArray((b as { seg?: { i?: unknown }[] }).seg?.[0]?.i);
/** The post before the first preview that puts a segment not on the Palette effect on it (still, tt 0). */
const FX_POST = { tt: 0, seg: [{ id: 0, fx: 11, ...STILL }] };
const kindOf = (b: unknown) => (isPreview(b) ? 'preview' : isSelect(b) ? 'select' : 'other');
/** Let the last 4–5 stop write settle (400 ms) and wait for its upload (the n-th) and select. */
async function settle(clock: FakeClock, fake: FakeWled, n: number) {
  await clock.advance(400);
  await vi.waitFor(() => expect(fake.uploads).toHaveLength(n));
  await vi.waitFor(() => expect(isSelect(lastPost(fake))).toBe(true));
}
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
    expect(lastPost(fake)).toEqual({ seg: [{ id: 1, col: [[255, 0, 0]], pal: 0, fx: 0 }] });
    await expect(driver.apply({ lightId: 'light.demo_strip', stops: [RED] }, ctx)).rejects.toThrow('not supported');
  });

  it('treats the main light (or a light without unique_id) as the strip when there is one segment', async () => {
    const { fake, driver, ctx, byId } = await setup({}, (host) => [strip('light.main', host, MAC), strip('light.plain', host, undefined)]);
    await driver.ready(fake.host);
    expect(driver.caps(byId.get('light.main')!, ctx).maxStops).toBe(5);
    expect(driver.caps(byId.get('light.plain')!, ctx).maxStops).toBe(5);
    await driver.apply({ lightId: 'light.main', stops: [GREEN] }, ctx);
    expect(lastPost(fake)).toEqual({ seg: [{ id: 0, col: [[0, 255, 0]], pal: 0, fx: 0 }] });
  });
});

describe('wled driver: stops', () => {
  it('1 stop: solid colour, palette 0, effect 0', async () => {
    const { fake, driver, ctx, calls } = await setup();
    await driver.apply({ lightId: 'light.demo_strip', stops: [RED], transition: 0.1 }, ctx);
    expect(fake.posts).toEqual([{ seg: [{ id: 0, col: [[255, 0, 0]], pal: 0, fx: 0 }] }]);
    expect(calls).toEqual([]);
  });

  it('2–3 stops: segment colours + Color Gradient palette (by name) on the Palette effect', async () => {
    const { fake, driver, ctx } = await setup();
    await driver.apply({ lightId: 'light.demo_strip', stops: [RED, GREEN, BLUE] }, ctx);
    expect(lastPost(fake)).toEqual({ seg: [{ id: 0, col: [[255, 0, 0], [0, 255, 0], [0, 0, 255]], pal: 4, fx: 11, ...STILL }] });
    await driver.apply({ lightId: 'light.demo_strip', stops: [RED, BLUE] }, ctx);
    expect(lastPost(fake)).toEqual({ seg: [{ id: 0, col: [[255, 0, 0], [128, 0, 128], [0, 0, 255]], pal: 4, fx: 11, ...STILL }] });
    expect(fake.uploads).toEqual([]);
  });

  it('looks the Color Gradient palette up by name', async () => {
    const { fake, driver, ctx } = await setup({ palettes: ['Default', 'Party', '* Colors 1&2', '* Color Gradient', 'Ocean'] });
    await driver.apply({ lightId: 'light.demo_strip', stops: [RED, GREEN, BLUE] }, ctx);
    expect(lastPost(fake)).toMatchObject({ seg: [{ id: 0, pal: 3 }] });
  });

  it('4–5 stops: paints the LEDs at once, then uploads palette0.json and selects the first custom palette', async () => {
    const { fake, driver, ctx, clock } = await setup();
    await driver.apply({ lightId: 'light.demo_strip', stops: [RED, YELLOW, GREEN, BLUE, MAGENTA] }, ctx);
    expect(fake.uploads).toEqual([]);
    // The strip starts solid (fx 0): the Palette effect first, then the LEDs (fx left alone).
    expect(fake.posts).toHaveLength(2);
    expect(fake.posts[0]).toEqual(FX_POST);
    expect(isPreview(fake.posts[1])).toBe(true);
    await settle(clock, fake, 1);
    expect(fake.uploads.map((u) => u.name)).toEqual(['palette0.json']);
    expect(JSON.parse(fake.uploads[0]!.content)).toEqual({
      palette: [0, 255, 0, 0, 64, 255, 255, 0, 128, 0, 255, 0, 191, 0, 0, 255, 255, 255, 0, 255],
    });
    expect(lastPost(fake)).toEqual({ tt: 0, seg: [{ id: 0, col: [[255, 0, 0], [255, 255, 0], [0, 255, 0]], pal: 255, ...STILL, frz: false }], v: true });
    expect(fake.state.seg[0]).toMatchObject({ pal: 255, fx: 11, frz: false });
    expect(fake.blackFrames).toEqual([]);
  });

  it('falls back to 3 stops (with one toast) when the firmware has no custom palettes', async () => {
    const { fake, driver, ctx, toasts } = await setup({ ver: '0.13.3' });
    await driver.apply({ lightId: 'light.demo_strip', stops: [RED, YELLOW, GREEN, BLUE, MAGENTA] }, ctx);
    await driver.apply({ lightId: 'light.demo_strip', stops: [RED, YELLOW, GREEN, BLUE] }, ctx);
    expect(fake.uploads).toEqual([]);
    expect(lastPost(fake)).toEqual({ seg: [{ id: 0, col: [[255, 0, 0], [255, 255, 0], [0, 255, 0]], pal: 4, fx: 11, ...STILL }] });
    expect(toasts).toEqual([FALLBACK_TOAST]);
  });

  it('without per-LED writes (no info.ver): uploads at most once per 1.5 s and sends live 3-stop colours in between', async () => {
    const { fake, driver, ctx, clock } = await setup();
    ctx.fetch = async (url: string | URL | Request, init?: RequestInit) => {
      if (!String(url).endsWith('/json/info')) return fetch(url, init);
      const info = (await (await fetch(url, init)).json()) as Record<string, unknown>;
      delete info.ver;
      return new Response(JSON.stringify(info));
    };
    await driver.ready(fake.host);
    const id = 'light.demo_strip';
    await driver.apply({ lightId: id, stops: [RED, YELLOW, GREEN, BLUE, MAGENTA] }, ctx);
    expect(fake.uploads).toHaveLength(1);
    await clock.advance(200);
    await driver.apply({ lightId: id, stops: [BLUE, YELLOW, GREEN, BLUE, MAGENTA] }, ctx);
    await clock.advance(200);
    await driver.apply({ lightId: id, stops: [GREEN, YELLOW, RED, BLUE, MAGENTA, RED] }, ctx);
    expect(fake.uploads).toHaveLength(1);
    // In between: the first 3 stops as a live Color Gradient.
    expect(lastPost(fake)).toEqual({ seg: [{ id: 0, col: [[0, 255, 0], [255, 255, 0], [255, 0, 0]], pal: 4, fx: 11, ...STILL }] });
    await clock.advance(1000);
    expect(fake.uploads).toHaveLength(1);
    await clock.advance(100);
    await vi.waitFor(() => expect(fake.uploads).toHaveLength(2));
    // The trailing upload carries the latest stops (5 at most) and selects the custom palette again.
    expect(JSON.parse(fake.uploads[1]!.content).palette.slice(0, 4)).toEqual([0, 0, 255, 0]);
    expect(JSON.parse(fake.uploads[1]!.content).palette).toHaveLength(20);
    await vi.waitFor(() => expect(lastPost(fake)).toMatchObject({ seg: [{ id: 0, pal: 255 }] }));
    // A 1–3 stop write cancels a pending upload.
    await driver.apply({ lightId: id, stops: [RED, YELLOW, GREEN, BLUE] }, ctx);
    await driver.apply({ lightId: id, stops: [RED] }, ctx);
    await clock.advance(3000);
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.uploads).toHaveLength(2);
    expect(fake.posts.some(isPreview)).toBe(false);
  });

  it('a drag of stop 4 on 5 stops (44 LEDs) sends only per-LED previews, then one upload and the select', async () => {
    const { fake, driver, ctx, clock } = await setup({ ver: '16.0.1', leds: 44 });
    const id = 'light.demo_strip';
    await driver.apply({ lightId: id, stops: [RED, YELLOW, GREEN, BLUE, MAGENTA] }, ctx);
    await settle(clock, fake, 1);
    await clock.advance(5000);
    const from = fake.posts.length;
    const drags: Hs[][] = [];
    for (let h = 230; h >= 160; h -= 10) {
      const stops: Hs[] = [RED, YELLOW, GREEN, [h, 1], MAGENTA];
      drags.push(stops);
      await driver.apply({ lightId: id, stops }, ctx);
      await clock.advance(100);
      expect(fake.state.seg[0]).toMatchObject({ frz: true, fx: 11 });
    }
    const previews = fake.posts.slice(from);
    expect(previews).toHaveLength(drags.length);
    expect(fake.uploads).toHaveLength(1);
    previews.forEach((body, n) => {
      expect(body).toEqual({ tt: 0, seg: [{ id: 0, i: expect.any(Array) }] });
      const leds = painted(body, 44);
      const stops = drags[n]!;
      // Every LED painted; each stop's colour sits at its palette position (k / 4 of the strip).
      expect(leds).toHaveLength(44);
      expect(leds).toEqual(perLedColours(stops, 44));
      stops.forEach((s, k) => expect(nearRgb(leds[Math.round((k * 43) / 4)]!, hsToRgb(s), 12)).toBe(true));
    });
    // The dragged stop moves: the LED under stop 4 follows it.
    expect(rgbToHs(painted(previews.at(-1), 44)[32]! as Rgb)[0]).toBeCloseTo(160, -1);
    // The drag settles: one upload of the last stops, one select (frz: false, Palette still, our palette).
    const final = drags.at(-1)!;
    await settle(clock, fake, 2);
    expect(JSON.parse(fake.uploads[1]!.content)).toEqual(paletteFile(final));
    const after = fake.posts.slice(from + drags.length);
    expect(after).toEqual([{ tt: 0, seg: [{ id: 0, col: gradientColours(final), pal: 200, ...STILL, frz: false }], v: true }]);
    expect(fake.state.seg[0]).toMatchObject({ frz: false, fx: 11, pal: 200, sx: 0 });
    expect(fake.tts.slice(from)).toEqual(Array.from({ length: drags.length + 1 }, () => 0));
    expect(fake.blackFrames).toEqual([]);
    // The strip ends on the uploaded palette, which looks like the last preview.
    expect(fake.render(0)).toEqual(perLedColours(final, 44));
    expect(fake.render(0)).toEqual(painted(previews.at(-1), 44));
    // Nothing arrives later.
    await clock.advance(5000);
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.posts.slice(from + drags.length)).toHaveLength(1);
    expect(fake.uploads).toHaveLength(2);
  });

  it('a preview still in flight when the upload is due lands before the final select', async () => {
    const { fake, driver, ctx, clock } = await setup({ ver: '16.0.1', leds: 44 });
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
    const applying = driver.apply({ lightId: 'light.demo_strip', stops: [RED, YELLOW, GREEN, BLUE, MAGENTA] }, ctx);
    // The upload falls due while the preview is still on its way: it waits behind it.
    await clock.advance(2000);
    await new Promise((r) => setTimeout(r, 100));
    expect(fake.uploads).toEqual([]);
    expect(fake.posts).toEqual([FX_POST]);
    release();
    await applying;
    await vi.waitFor(() => expect(isSelect(lastPost(fake))).toBe(true));
    expect(fake.posts.map(kindOf)).toEqual(['other', 'preview', 'select']);
    expect(fake.state.seg[0]?.frz).toBe(false);
  });

  it('a write during the upload is previewed after the select and uploaded next', async () => {
    const { fake, driver, ctx, clock } = await setup({ ver: '16.0.1', leds: 44 });
    const id = 'light.demo_strip';
    await driver.apply({ lightId: id, stops: [RED, YELLOW, GREEN, BLUE, MAGENTA] }, ctx);
    await clock.advance(400); // upload starts
    const later: Hs[] = [RED, YELLOW, GREEN, [200, 1], MAGENTA];
    await driver.apply({ lightId: id, stops: later }, ctx);
    await vi.waitFor(() => expect(fake.uploads).toHaveLength(1));
    const kinds = () => fake.posts.map(kindOf);
    expect(kinds()).toEqual(['other', 'preview', 'select', 'preview']);
    // The next upload waits for the rate limit (1.5 s after the first).
    await clock.advance(1000);
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.uploads).toHaveLength(1);
    await clock.advance(500);
    await vi.waitFor(() => expect(fake.uploads).toHaveLength(2));
    await vi.waitFor(() => expect(kinds()).toEqual(['other', 'preview', 'select', 'preview', 'select']));
    expect(fake.render(0)).toEqual(perLedColours(later, 44));
  });

  it('3-stop drags are unchanged: Color Gradient colours only, no per-LED writes, no upload', async () => {
    const { fake, driver, ctx, clock } = await setup({ ver: '16.0.1', leds: 44 });
    const id = 'light.demo_strip';
    for (let h = 240; h >= 180; h -= 20) {
      await driver.apply({ lightId: id, stops: [RED, GREEN, [h, 1]] }, ctx);
      expect(lastPost(fake)).toEqual({ seg: [{ id: 0, col: gradientColours([RED, GREEN, [h, 1]]), pal: 4, fx: 11, ...STILL }] });
      await clock.advance(100);
    }
    await clock.advance(3000);
    expect(fake.posts).toHaveLength(4);
    expect(fake.uploads).toEqual([]);
  });

  it('a 1–3 stop write after a preview unfreezes the strip; the read-back keeps the painted stops', async () => {
    const { fake, driver, ctx, clock, stored, published } = await setup({ ver: '16.0.1', leds: 44 });
    const id = 'light.demo_strip';
    const five = [RED, YELLOW, GREEN, BLUE, MAGENTA];
    stored.set(id, five);
    // The upload fails: the strip stays frozen on the preview (on the Palette effect, col[0] red).
    ctx.fetch = (url: string | URL | Request, init?: RequestInit) =>
      String(url).endsWith('/upload') ? Promise.resolve(new Response('no', { status: 500 })) : fetch(url, init);
    await driver.apply({ lightId: id, stops: five }, ctx);
    await clock.advance(400);
    await clock.advance(300);
    await vi.waitFor(() => expect(fake.requests.filter((r) => r === 'GET /json/state').length).toBeGreaterThan(1));
    await driver.poll();
    expect(fake.state.seg[0]).toMatchObject({ frz: true, fx: 11 });
    expect(published).toEqual([]);
    await driver.apply({ lightId: id, stops: [RED, GREEN] }, ctx);
    expect(lastPost(fake)).toEqual({ seg: [{ id: 0, col: gradientColours([RED, GREEN]), pal: 4, fx: 11, ...STILL, frz: false }] });
    expect(fake.state.seg[0]?.frz).toBe(false);
    await driver.apply({ lightId: id, stops: [GREEN] }, ctx);
    expect(lastPost(fake)).toEqual({ seg: [{ id: 0, col: [[0, 255, 0]], pal: 0, fx: 0 }] });
  });

  it('no black flash: one 5-stop change on the Palette effect is preview, upload, select; no fx, tt 0 on every post', async () => {
    const { fake, driver, ctx, clock } = await setup({ ver: '16.0.1', leds: 44, gradient: true });
    await driver.ready(fake.host);
    const five: Hs[] = [RED, YELLOW, GREEN, BLUE, MAGENTA];
    await driver.apply({ lightId: 'light.demo_strip', stops: five }, ctx);
    await settle(clock, fake, 1);
    const writes = fake.requests.filter((r) => r.startsWith('POST'));
    expect(writes).toEqual(['POST /json/state', 'POST /upload', 'POST /json/state']);
    expect(fake.posts).toEqual([
      { tt: 0, seg: [{ id: 0, i: expect.any(Array) }] },
      { tt: 0, seg: [{ id: 0, col: gradientColours(five), pal: 200, ...STILL, frz: false }], v: true },
    ]);
    expect(painted(fake.posts[0], 44)).toEqual(perLedColours(five, 44));
    // No post changes the effect (no effect blend), every post skips the crossfade, no frame of black.
    expect(fake.posts.some((b) => (b as { seg: { fx?: number }[] }).seg[0]!.fx !== undefined)).toBe(false);
    expect(fake.tts).toEqual([0, 0]);
    expect(fake.blackFrames).toEqual([]);
    expect(fake.state.seg[0]).toMatchObject({ fx: 11, pal: 200, frz: false });
    // A second change: the same three writes, still no fx.
    await clock.advance(2000);
    await driver.apply({ lightId: 'light.demo_strip', stops: [RED, YELLOW, GREEN, [200, 1], MAGENTA] }, ctx);
    await settle(clock, fake, 2);
    expect(fake.posts.slice(2).map(kindOf)).toEqual(['preview', 'select']);
    expect(fake.posts.some((b) => (b as { seg: { fx?: number }[] }).seg[0]!.fx !== undefined)).toBe(false);
    expect(fake.tts).toEqual([0, 0, 0, 0]);
    expect(fake.blackFrames).toEqual([]);
  });

  it('no black flash on a long segment: the first "i" post paints from LED 0, the rest follows at once', async () => {
    const { fake, driver, ctx, clock } = await setup({ ver: '16.0.1', leds: 300, gradient: true });
    await driver.ready(fake.host);
    const five: Hs[] = [RED, YELLOW, GREEN, BLUE, MAGENTA];
    await driver.apply({ lightId: 'light.demo_strip', stops: five }, ctx);
    expect(fake.posts.map(kindOf)).toEqual(['preview', 'preview']);
    expect(fake.posts.every((b) => (b as { tt?: number }).tt === 0)).toBe(true);
    // Only LEDs past the first post's 256 wait (one post) on WLED's first-freeze black.
    expect(fake.blackFrames).toEqual([{ post: 0, seg: 0, reason: 'unpainted' }]);
    expect(fake.render(0)).toEqual(perLedColours(five, 300));
    await settle(clock, fake, 1);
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

describe('wled driver: custom palette ids', () => {
  const FIVE = [RED, YELLOW, GREEN, BLUE, MAGENTA];

  it('WLED 16: finds the custom palette in /json/palx after the upload and selects 200', async () => {
    const { fake, driver, ctx, clock } = await setup({ ver: '16.0.1' });
    await driver.apply({ lightId: 'light.demo_strip', stops: FIVE }, ctx);
    await settle(clock, fake, 1);
    expect(fake.uploads.map((u) => u.name)).toEqual(['palette0.json']);
    expect(fake.requests).toContain('GET /json/palx');
    expect(lastPost(fake)).toEqual({ tt: 0, seg: [{ id: 0, col: [[255, 0, 0], [255, 255, 0], [0, 255, 0]], pal: 200, ...STILL, frz: false }], v: true });
    expect(fake.state.seg[0]).toMatchObject({ pal: 200, fx: 11, sx: 0, ix: 112, c1: 0, o1: false, o2: false, o3: false });
  });

  it('WLED 0.14/0.15: selects 255 - N', async () => {
    const { fake, driver, ctx, clock } = await setup({ ver: '0.15.0', paletteIds: 'legacy' });
    await driver.apply({ lightId: 'light.demo_strip', stops: FIVE }, ctx);
    await settle(clock, fake, 1);
    expect(lastPost(fake)).toMatchObject({ seg: [{ id: 0, pal: 255 }] });
    expect(fake.state.seg[0]?.pal).toBe(255);
  });

  it('the gradient payload keeps the Palette effect still: c1 0, o1–o3 off, Size from /json/fxdata', async () => {
    const { fake, driver, ctx } = await setup({ ver: '16.0.1' });
    await driver.apply({ lightId: 'light.demo_strip', stops: [RED, GREEN, BLUE] }, ctx);
    expect(lastPost(fake)).toMatchObject({ seg: [{ id: 0, pal: 4, fx: 11, sx: 0, ix: 112, c1: 0, o1: false, o2: false, o3: false }] });
    expect(fxDefaults(WLED_PALETTE_FXDATA)).toEqual({ ix: 112, c1: 0, o1: 1, o2: 0, o3: 1 });
    expect(fxDefaults('')).toEqual({});
  });

  it('reads a segment on pal 200 back as our stops (palette found when the host loads)', async () => {
    const { fake, driver, stored } = await setup({ ver: '16.0.1' });
    const id = 'light.demo_strip';
    fake.files.set('palette0.json', JSON.stringify({ palette: [0, 255, 0, 0, 64, 255, 255, 0, 128, 0, 255, 0, 191, 0, 0, 255, 255, 255, 0, 255] }));
    Object.assign(fake.state.seg[0]!, { fx: 11, pal: 200 });
    await driver.ready(fake.host);
    await driver.poll();
    expect(stored.get(id)).toEqual(FIVE);
    // pal 255 is not ours on WLED 16.
    stored.delete(id);
    Object.assign(fake.state.seg[0]!, { pal: 255 });
    await driver.poll();
    expect(stored.get(id)).toBeUndefined();
  });

  it('logs a rejected custom palette id (the state answers pal 0) with the host', async () => {
    const { fake, driver, ctx, clock } = await setup({ ver: '16.0.1' });
    // A palx that lists no custom palette: the driver falls back to 255, which WLED 16 rejects.
    ctx.fetch = (url: string | URL | Request, init?: RequestInit) =>
      String(url).includes('/json/palx') ? Promise.resolve(new Response(JSON.stringify({ m: 1, p: {} }))) : fetch(url, init);
    const warn = vi.spyOn(log, 'warn');
    try {
      await driver.apply({ lightId: 'light.demo_strip', stops: FIVE }, ctx);
      await settle(clock, fake, 1);
      expect(lastPost(fake)).toMatchObject({ seg: [{ id: 0, pal: 255 }] });
      expect(fake.state.seg[0]?.pal).toBe(0);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`${fake.host}.*rejected custom palette id 255.*pal 0`)));
    } finally {
      warn.mockRestore();
    }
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
    expect(lastPost(fake)).toEqual({ seg: [{ id: 0, fx: 9, sx: 200, ix: 255, pal: 6 }] });
    await driver.nativeEffect('light.demo_strip', { fx: 2 });
    expect(lastPost(fake)).toEqual({ seg: [{ id: 0, fx: 2 }] });
    await expect(driver.nativeEffect('light.demo_strip', { fx: 'Nope' })).rejects.toThrow('unknown WLED effect');
  });
});

describe('wled driver: read-back', () => {
  it('reads stops from /json/state: solid, Color Gradient, our custom palette', async () => {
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
    // A custom palette file written by someone (e.g. us before a restart) is read once.
    fake.files.set('palette0.json', JSON.stringify({ palette: [0, 255, 0, 0, 128, 0, 255, 0, 192, 0, 0, 255, 255, 255, 255, 0] }));
    Object.assign(seg, { pal: 255 });
    await driver.poll();
    expect(stored.get(id)).toEqual([RED, GREEN, BLUE, YELLOW]);
    // Another palette or effect: stored stops stay.
    Object.assign(seg, { pal: 7 });
    const n = published.length;
    await driver.poll();
    expect(published).toHaveLength(n);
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
