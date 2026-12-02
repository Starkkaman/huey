// Live LED feed (server/src/live-feed.ts) over a real websocket against the fake WLED (/ws live view, /json/live).
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { startFakeWled, WLED_EFFECTS, type FakeWledOptions } from '../../test/fake-ha/src/wled.js';
import { LiveFeed, parseJsonLive, parseLiveFrame, sliceHex, type FeedTarget, type LiveFeedOptions } from '../src/live-feed.js';

type Msg = { t: string; at: number; leds?: string; n?: number; code?: string; entity_id?: string };

const hex = (c: number[]) => c.map((x) => x.toString(16).toUpperCase().padStart(2, '0')).join('');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(fn: () => T | undefined | false, timeout = 4000): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(10);
  }
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** Fake WLED (3 segments × 20 LEDs: red, green, blue, full brightness) + a LiveFeed behind a tiny ws server. */
async function setup(fakeOpts: FakeWledOptions = {}, feedOpts: LiveFeedOptions = {}) {
  const fake = await startFakeWled({ segments: 3, leds: 20, ...fakeOpts });
  cleanups.push(() => fake.close());
  fake.state.bri = 255;
  [[255, 0, 0], [0, 255, 0], [0, 0, 255]].forEach((c, i) => (fake.state.seg[i]!.col[0] = c));
  const targets: Record<string, FeedTarget> = {
    'light.strip_main': { kind: 'wled', host: fake.host },
    'light.strip_seg_0': { kind: 'wled', host: fake.host, seg: 0 },
    'light.strip_seg_1': { kind: 'wled', host: fake.host, seg: 1 },
    'light.strip_seg_2': { kind: 'wled', host: fake.host, seg: 2 },
    'light.lamp': { kind: 'not_wled' },
  };
  const feed = new LiveFeed({ resolve: (id) => targets[id] ?? { kind: 'unknown' } }, feedOpts);
  const wss = new WebSocketServer({ noServer: true });
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => {
    const id = new URL(req.url ?? '/', 'http://x').searchParams.get('entity_id') ?? '';
    wss.handleUpgrade(req, socket, head, (ws) => feed.attach(ws, id));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  cleanups.push(
    () =>
      new Promise<void>((r) => {
        feed.close();
        wss.close();
        server.closeAllConnections();
        server.close(() => r());
      }),
  );
  const connect = async (entityId: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/live?entity_id=${entityId}`);
    const msgs: Msg[] = [];
    let closed = false;
    ws.on('message', (raw) => msgs.push({ ...(JSON.parse(String(raw)) as Msg), at: Date.now() }));
    ws.on('close', () => (closed = true));
    cleanups.push(() => ws.close());
    await new Promise((r) => ws.once('open', r));
    return { ws, msgs, frames: () => msgs.filter((m) => m.t === 'frame'), closed: () => closed };
  };
  return { fake, feed, connect };
}

describe('live feed: frames', () => {
  it('sends hello, then the segment slice in strip order (brightness as WLED shows it)', async () => {
    const { fake, connect } = await setup();
    const c = await connect('light.strip_seg_1');
    await until(() => c.frames().length >= 1);
    expect(c.msgs[0]).toMatchObject({ t: 'hello', entity_id: 'light.strip_seg_1', n: 20 });
    expect(c.frames()[0]!.leds).toBe(hex([0, 255, 0]).repeat(20));
    // Global brightness 128 → the live view is scaled by WLED; Huey passes it on as it is.
    await fetch(`http://${fake.host}/json/state`, { method: 'POST', body: JSON.stringify({ bri: 128 }) });
    await until(() => c.frames().at(-1)!.leds === hex([0, 128, 0]).repeat(20));
    // Segment brightness too.
    await fetch(`http://${fake.host}/json/state`, { method: 'POST', body: JSON.stringify({ bri: 255, seg: [{ id: 1, bri: 51 }] }) });
    await until(() => c.frames().at(-1)!.leds === hex([0, 51, 0]).repeat(20));
    expect(fake.wsConnects).toBe(1);
    expect(fake.liveFrames).toBeGreaterThan(0);
    expect(fake.requests.filter((r) => r === 'GET /json/live')).toEqual([]);
    expect(c.msgs.filter((m) => m.t === 'hello')).toHaveLength(1);
  });

  it('the main light of a multi-segment strip shows the whole strip', async () => {
    const { connect } = await setup();
    const c = await connect('light.strip_main');
    await until(() => c.frames().length >= 1);
    expect(c.msgs[0]).toMatchObject({ t: 'hello', n: 60 });
    expect(c.frames()[0]!.leds).toBe(hex([255, 0, 0]).repeat(20) + hex([0, 255, 0]).repeat(20) + hex([0, 0, 255]).repeat(20));
  });

  it('maps a downsampled live view (every n-th LED) onto the segment range', async () => {
    const { connect } = await setup({ maxLiveLeds: 32 });
    const c = await connect('light.strip_seg_1');
    await until(() => c.frames().length >= 1);
    expect(c.msgs[0]).toMatchObject({ t: 'hello', n: 20 });
    expect(c.frames()[0]!.leds).toBe(hex([0, 255, 0]).repeat(20));
    const d = await connect('light.strip_seg_2');
    await until(() => d.frames().length >= 1);
    expect(d.frames()[0]!.leds).toBe(hex([0, 0, 255]).repeat(20));
  });

  it('animated effect: at most 10 frames/s, each one different', async () => {
    const { fake, connect } = await setup();
    fake.state.seg[0]!.fx = WLED_EFFECTS.indexOf('Rainbow');
    fake.state.seg[0]!.sx = 255;
    const c = await connect('light.strip_seg_0');
    await until(() => c.frames().length >= 1);
    const from = c.frames().length;
    await sleep(2000);
    const fr = c.frames().slice(from - 1);
    expect(fr.length - 1).toBeGreaterThanOrEqual(10);
    expect(fr.length - 1).toBeLessThanOrEqual(21);
    for (let i = 1; i < fr.length; i++) {
      expect(fr[i]!.at - fr[i - 1]!.at).toBeGreaterThanOrEqual(90);
      expect(fr[i]!.leds).not.toBe(fr[i - 1]!.leds);
    }
    expect(fr[0]!.leds).toHaveLength(20 * 6);
  });

  it('a still strip sends only on change, plus a keep-alive', async () => {
    const { connect } = await setup({}, { keepAliveMs: 1000 });
    const c = await connect('light.strip_seg_0');
    await until(() => c.frames().length >= 1);
    await sleep(700);
    expect(c.frames()).toHaveLength(1);
    await until(() => c.frames().length >= 3, 3000);
    const [a, b, d] = c.frames();
    expect(b!.leds).toBe(a!.leds);
    expect(d!.leds).toBe(a!.leds);
    expect(b!.at - a!.at).toBeGreaterThanOrEqual(950);
    expect(b!.at - a!.at).toBeLessThan(1400);
  });

  it('sends off when the strip or the segment is off, frames again when it is back', async () => {
    const { fake, connect } = await setup();
    const c = await connect('light.strip_seg_1');
    await until(() => c.frames().length >= 1);
    const post = (body: unknown) => fetch(`http://${fake.host}/json/state`, { method: 'POST', body: JSON.stringify(body) });
    await post({ on: false });
    await until(() => c.msgs.at(-1)?.t === 'off');
    await post({ on: true });
    await until(() => c.msgs.at(-1)?.t === 'frame');
    await post({ seg: [{ id: 1, on: false }] });
    await until(() => c.msgs.at(-1)?.t === 'off');
    expect(c.msgs.filter((m) => m.t === 'off')).toHaveLength(2);
    expect(c.closed()).toBe(false);
  });

  it('drops frames for a slow client instead of queueing them', async () => {
    const { connect } = await setup({}, { maxBuffered: -1 });
    const c = await connect('light.strip_seg_0');
    await until(() => c.msgs.length >= 1);
    await sleep(500);
    expect(c.msgs.map((m) => m.t)).toEqual(['hello']);
  });
});

describe('live feed: errors', () => {
  it('unknown entity and non-WLED lights get an error, then the socket closes', async () => {
    const { connect } = await setup();
    const a = await connect('light.nope');
    await until(() => a.closed());
    expect(a.msgs).toMatchObject([{ t: 'error', code: 'unknown_entity' }]);
    const b = await connect('light.lamp');
    await until(() => b.closed());
    expect(b.msgs).toMatchObject([{ t: 'error', code: 'not_wled' }]);
  });

  it('unreachable: error once, the socket stays, frames come back with the strip', async () => {
    const { fake, connect } = await setup({}, { retryMs: 300 });
    const c = await connect('light.strip_seg_0');
    await until(() => c.frames().length >= 1);
    fake.down = true;
    await until(() => c.msgs.some((m) => m.t === 'error'));
    expect(c.msgs.find((m) => m.t === 'error')).toMatchObject({ code: 'unreachable' });
    const n = c.frames().length;
    await sleep(600);
    expect(c.frames()).toHaveLength(n);
    expect(c.msgs.filter((m) => m.t === 'error')).toHaveLength(1);
    fake.down = false;
    fake.state.seg[0]!.col[0] = [255, 255, 0];
    await until(() => c.frames().at(-1)!.leds === hex([255, 255, 0]).repeat(20), 5000);
    expect(c.closed()).toBe(false);
  });
});

describe('live feed: upstream', () => {
  it('shares one WLED socket per host and closes it 5 s after the last client', async () => {
    const { fake, feed, connect } = await setup();
    const a = await connect('light.strip_seg_0');
    const b = await connect('light.strip_seg_2');
    await until(() => a.frames().length >= 1 && b.frames().length >= 1);
    expect(b.frames()[0]!.leds).toBe(hex([0, 0, 255]).repeat(20));
    expect(fake.wsConnects).toBe(1);
    expect(fake.wsOpen).toBe(1);
    a.ws.close();
    b.ws.close();
    await until(() => a.closed() && b.closed());
    const left = Date.now();
    await sleep(4000);
    expect(fake.wsOpen).toBe(1);
    expect(feed.hosts()).toEqual([fake.host]);
    await until(() => fake.wsOpen === 0, 3000);
    expect(Date.now() - left).toBeGreaterThanOrEqual(4900);
    expect(feed.hosts()).toEqual([]);
  }, 12000);

  it('a client within the 5 s keeps the same WLED socket', async () => {
    const { fake, connect } = await setup();
    const a = await connect('light.strip_seg_0');
    await until(() => a.frames().length >= 1);
    a.ws.close();
    await until(() => a.closed());
    await sleep(300);
    const b = await connect('light.strip_seg_1');
    await until(() => b.frames().length >= 1);
    expect(fake.wsConnects).toBe(1);
  });

  it('falls back to polling /json/live at 5 Hz when WLED refuses its websocket', async () => {
    const { fake, connect } = await setup({}, { keepAliveMs: 60000 });
    fake.wsMode = 'off';
    fake.state.seg[1]!.fx = WLED_EFFECTS.indexOf('Rainbow');
    fake.state.seg[1]!.sx = 255;
    const c = await connect('light.strip_seg_1');
    await until(() => c.frames().length >= 1);
    expect(c.msgs[0]).toMatchObject({ t: 'hello', n: 20 });
    const polls = () => fake.requests.filter((r) => r === 'GET /json/live').length;
    const p0 = polls();
    const f0 = c.frames().length;
    await sleep(2000);
    expect(polls() - p0).toBeGreaterThanOrEqual(7);
    expect(polls() - p0).toBeLessThanOrEqual(11);
    expect(c.frames().length - f0).toBeGreaterThanOrEqual(7);
    expect(fake.wsOpen).toBe(0);
    // Off/on still noticed (state polled over HTTP).
    await fetch(`http://${fake.host}/json/state`, { method: 'POST', body: JSON.stringify({ on: false }) });
    await until(() => c.msgs.at(-1)?.t === 'off');
  });

  it('falls back to /json/live when the socket has no live view, keeping the socket for state', async () => {
    const { fake, connect } = await setup({}, { liveTimeoutMs: 500 });
    fake.wsMode = 'state';
    const c = await connect('light.strip_seg_2');
    await until(() => c.frames().length >= 1);
    expect(c.frames()[0]!.leds).toBe(hex([0, 0, 255]).repeat(20));
    expect(fake.wsOpen).toBe(1);
    expect(fake.liveFrames).toBe(0);
    expect(fake.requests).toContain('GET /json/live');
    expect(fake.requests).not.toContain('GET /json/state');
  });
});

describe('live feed: frame parsing', () => {
  it('parses 1D and 2D live-view frames and /json/live', () => {
    const v1 = parseLiveFrame(Uint8Array.from([0x4c, 1, 1, 2, 3, 4, 5, 6]))!;
    expect(v1.version).toBe(1);
    expect([...v1.rgb]).toEqual([1, 2, 3, 4, 5, 6]);
    expect(parseLiveFrame(Uint8Array.from([0x41, 1, 1, 2, 3]))).toBeUndefined();
    const v2 = parseLiveFrame(Uint8Array.from([0x4c, 2, 2, 1, 9, 9, 9, 7, 7, 7]))!;
    expect(v2).toMatchObject({ version: 2, w: 2, h: 1 });
    expect([...v2.rgb]).toEqual([9, 9, 9, 7, 7, 7]);
    const j = parseJsonLive({ leds: ['FF0000', '00ff00'], n: 2 })!;
    expect(j.step).toBe(2);
    expect([...j.rgb]).toEqual([255, 0, 0, 0, 255, 0]);
  });

  it('maps samples to a range: 1D steps, 2D rectangles of a downsampled matrix', () => {
    // 300 LEDs downsampled by 2 → 150 samples; LEDs 100..103 are samples 50, 50, 51, 51.
    const rgb = new Uint8Array(150 * 3);
    for (let s = 0; s < 150; s++) rgb[s * 3] = s;
    expect(sliceHex({ rgb, version: 1 }, { start: 100, stop: 104 }, { count: 300 })).toBe('320000320000330000330000');
    // 4×2 matrix sent as 2×1: rect x 2..4, y 0..2 → right half → sample 1 for all four LEDs.
    const m = { rgb: Uint8Array.from([1, 1, 1, 2, 2, 2]), version: 2 as const, w: 2, h: 1 };
    expect(sliceHex(m, { start: 2, stop: 4, startY: 0, stopY: 2 }, { count: 8, matrix: { w: 4, h: 2 } })).toBe('020202'.repeat(4));
  });
});
