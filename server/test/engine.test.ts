// Effects engine against a fake clock: scheduler, built-ins, strips, sync, interplay, global cap.
import { describe, expect, it } from 'vitest';
import { DEMO_BANDS, makePicture } from '../../test/fake-ha/src/index.js';
import type { DriverCommand } from '../src/drivers/types.js';
import { EffectRegistry } from '../src/effects.js';
import { EFFECTS } from '../src/engine/builtins.js';
import { hueDelta, parseColours, rgbToHsv } from '../src/engine/colour.js';
import { Engine, type PersistedRun } from '../src/engine/index.js';
import { Sources } from '../src/engine/sources.js';
import { transform } from '../src/engine/sync.js';
import type { HaState } from '../src/ha-types.js';
import { RateLimiter } from '../src/limiter.js';
import type { EffectParams, Light, Settings } from '../src/protocol.js';
import { defaultSettings } from '../src/settings.js';
import { FakeClock } from './fake-clock.js';

const ALL_FX = ['Solid', 'Breathe', 'Colorloop', 'Rainbow', 'Palette', 'Fire 2012', 'Pacifica', 'Aurora'];

function bulb(id: string, room: string, extra: Partial<Light> = {}): Light {
  return {
    id, name: id, roomId: room, driver: 'ha-light', kind: 'bulb', icon: 'bulb', available: true, on: true, brightness: 0.8,
    mode: 'colour', hs: [0, 1], minKelvin: 2000, maxKelvin: 6500, caps: { colour: true, white: true, brightness: true }, ...extra,
  };
}

function strip(id: string, room: string, effects = ALL_FX): Light {
  return {
    ...bulb(id, room), driver: 'wled', kind: 'strip', icon: 'strip', stops: [[0, 1], [120, 1], [240, 1]],
    caps: { colour: true, white: false, brightness: true, maxStops: 3, effects, palettes: ['Default', 'Lava'] },
  };
}

interface Sent {
  t: number;
  cmd: DriverCommand;
}

function harness(lightList: Light[], o: { settings?: Partial<Settings>; fetchImage?: (url: string) => Promise<Uint8Array>; saved?: PersistedRun[]; clock?: FakeClock; sendMs?: number } = {}) {
  const clock = o.clock ?? new FakeClock();
  const lights = new Map(lightList.map((l) => [l.id, l]));
  const settings: Settings = { ...defaultSettings(), ...o.settings };
  const effects = new EffectRegistry();
  const sent: Sent[] = [];
  const natives: { id: string; fx: unknown }[] = [];
  const persisted: PersistedRun[][] = [];
  const interval = (id: string) => (lights.get(id)?.driver === 'wled' ? 100 : 400);
  const limiter = new RateLimiter({
    clock,
    intervalFor: interval,
    send: async (cmd) => {
      sent.push({ t: clock.now(), cmd });
      // sendMs: each command stays in flight this long (the light is busy in the limiter).
      if (o.sendMs) await new Promise<void>((r) => clock.setTimeout(r, o.sendMs!));
    },
    onError: () => undefined,
  });
  let states = new Map<string, HaState>();
  const sources = new Sources({ settings: () => settings, now: () => clock.now(), fetchImage: o.fetchImage ?? (() => Promise.reject(new Error('no pictures'))) });
  const engine = new Engine({
    clock,
    effects,
    lights: { light: (id) => lights.get(id), driverId: (id) => lights.get(id)?.driver, intervalFor: interval },
    limiter,
    sources,
    native: async (id, fx) => void natives.push({ id, fx }),
    storedStops: () => undefined,
    settings: () => settings,
    persist: (runs) => void persisted.push(runs),
  });
  if (o.saved) engine.restore(o.saved);
  const setState = (entity_id: string, state: string, attributes: Record<string, unknown> = {}) => {
    states = new Map(states);
    states.set(entity_id, { entity_id, state, attributes, last_changed: '', last_updated: '', context: { id: 'x', parent_id: null, user_id: null } } as HaState);
    sources.setStates(states, [entity_id]);
  };
  const of = (id: string) => sent.filter((s) => s.cmd.lightId === id);
  const start = (effect: string, ids: string[], params: EffectParams = {}) => effects.start(effect, ids, params).runId;
  return { clock, lights, settings, effects, engine, sent, natives, persisted, limiter, sources, setState, of, start };
}

const gaps = (list: Sent[]) => list.slice(1).map((s, i) => s.t - list[i]!.t);
const inRange = (cmd: DriverCommand) => {
  if (cmd.hs) {
    expect(cmd.hs[0]).toBeGreaterThanOrEqual(0);
    expect(cmd.hs[0]).toBeLessThan(360);
    expect(cmd.hs[1]).toBeGreaterThanOrEqual(0);
    expect(cmd.hs[1]).toBeLessThanOrEqual(1);
  }
  if (cmd.brightness !== undefined) {
    expect(cmd.brightness).toBeGreaterThanOrEqual(0);
    expect(cmd.brightness).toBeLessThanOrEqual(1);
  }
  expect(cmd.transition).toBeGreaterThanOrEqual(0);
};

describe('drift', () => {
  it('takes lapMin for one lap, one step per ≥ 2 s with transition = 0.85 × gap', async () => {
    const h = harness([bulb('light.a', 'r1')]);
    h.start('drift', ['light.a'], { lapMin: 1, spread: 'together' });
    await h.clock.advance(61_000);
    const list = h.of('light.a');
    expect(list.length).toBeGreaterThanOrEqual(29);
    for (const g of gaps(list)) expect(g).toBeGreaterThanOrEqual(2000);
    for (const s of list) {
      expect(s.cmd.transition).toBe(1.7);
      // Each step lands where the hue should be at the end of its gap (the transition gets there a little early).
      const want = ((360 * (s.t + 2000)) / 60_000) % 360;
      expect(Math.abs(hueDelta(want, s.cmd.hs![0]))).toBeLessThan(0.5);
    }
  });

  it('transition ratio per driver (settings.rateLimits.transitionRatio), at least 0.4 s', async () => {
    const h = harness([bulb('light.a', 'r1'), strip('light.s', 'r1')], { settings: { rateLimits: { drivers: {}, lights: {}, transitionRatio: { 'ha-light': 0.5, wled: 0.1 } } } });
    h.start('drift', ['light.a', 'light.s'], { lapMin: 1, spread: 'together' });
    await h.clock.advance(10_000);
    expect(new Set(h.of('light.a').map((s) => s.cmd.transition))).toEqual(new Set([1])); // 0.5 × 2 s
    expect(new Set(h.of('light.s').map((s) => s.cmd.transition))).toEqual(new Set([0.4])); // 0.1 × 2 s → the 0.4 s floor
    // An effect's own smaller factor still wins (candle: 0.8 × the gap < 0.85).
    const c = harness([bulb('light.a', 'r1')]);
    c.start('candle', ['light.a'], { speed: 0.5 });
    await c.clock.advance(20_000);
    const list = c.of('light.a');
    for (const [i, g] of gaps(list).entries()) expect(list[i]!.cmd.transition).toBeCloseTo(Math.max(0.4, (0.8 * g) / 1000), 1);
  });

  it('slow laps step one degree at a time', async () => {
    const h = harness([bulb('light.a', 'r1', { hs: [100, 0.8] })]);
    h.start('drift', ['light.a'], { lapMin: 120, spread: 'together' });
    await h.clock.advance(65_000);
    const list = h.of('light.a');
    expect(gaps(list)).toEqual([20_000, 20_000, 20_000]);
    expect(list.map((s) => Math.round(s.cmd.hs![0]))).toEqual([101, 102, 103, 104]);
    expect(list[0]!.cmd.transition).toBe(17);
  });

  it('staggered spreads the phase across rooms; together keeps them in step', async () => {
    const ls = [bulb('light.a', 'r1'), bulb('light.b', 'r2'), bulb('light.c', 'r3')];
    const h = harness(ls);
    h.start('drift', ['light.a', 'light.b', 'light.c'], { lapMin: 60, spread: 'staggered' });
    await h.clock.advance(10);
    expect(['light.a', 'light.b', 'light.c'].map((id) => Math.round(h.of(id)[0]!.cmd.hs![0]))).toEqual([1, 241, 121]);
    const t = harness(ls);
    t.start('drift', ['light.a', 'light.b', 'light.c'], { lapMin: 60, spread: 'together' });
    await t.clock.advance(10);
    expect(['light.a', 'light.b', 'light.c'].map((id) => Math.round(t.of(id)[0]!.cmd.hs![0]))).toEqual([1, 1, 1]);
  });

  it('staggered in a single room spreads over the lights', async () => {
    const h = harness([bulb('light.a', 'r1'), bulb('light.b', 'r1')]);
    h.start('drift', ['light.a', 'light.b'], { lapMin: 60, spread: 'staggered' });
    await h.clock.advance(10);
    expect(Math.round(h.of('light.b')[0]!.cmd.hs![0])).toBe(181);
  });

  it('rotates every stop of a strip', async () => {
    const h = harness([strip('light.s', 'r1')]);
    h.start('drift', ['light.s'], { lapMin: 60 });
    await h.clock.advance(10);
    expect(h.of('light.s')[0]!.cmd.stops!.map((s) => Math.round(s[0]))).toEqual([1, 121, 241]);
    expect(h.natives).toEqual([]);
  });
});

describe('built-ins', () => {
  const floors: Record<string, number> = { breathe: 2000, candle: 1500, fireplace: 1500, aurora: 3000, ocean: 2000, party: 1000, rainbow: 2000, sunset: 2000, sunrise: 2000 };
  for (const [name, floor] of Object.entries(floors)) {
    for (const speed of [0, 1]) {
      it(`${name} (speed ${speed}) gives in-range values at ≥ ${floor} ms per bulb`, async () => {
        const h = harness([bulb('light.a', 'r1'), bulb('light.b', 'r2', { caps: { colour: false, white: true, brightness: true }, hs: undefined, mode: 'white', kelvin: 3000 })]);
        h.start(name, ['light.a', 'light.b'], { speed, intensity: 1, durationMin: 2 });
        await h.clock.advance(60_000);
        for (const id of ['light.a', 'light.b']) {
          const list = h.of(id);
          expect(list.length).toBeGreaterThan(2);
          for (const g of gaps(list)) expect(g).toBeGreaterThanOrEqual(floor);
          for (const s of list) inRange(s.cmd);
        }
        // White-only lights get kelvin, never hs.
        for (const s of h.of('light.b')) {
          expect(s.cmd.hs).toBeUndefined();
          if (s.cmd.kelvin !== undefined) expect(s.cmd.kelvin).toBeGreaterThanOrEqual(2000);
        }
      });
    }
  }

  it('candle and fireplace stay warm; fireplace is deeper orange', async () => {
    const h = harness([bulb('light.a', 'r1'), bulb('light.b', 'r1')]);
    h.start('candle', ['light.a'], { speed: 1, intensity: 1 });
    h.start('fireplace', ['light.b'], { speed: 1, intensity: 1 });
    await h.clock.advance(30_000);
    for (const s of h.of('light.a')) expect(s.cmd.hs![0]).toSatisfy((x: number) => x >= 24 && x <= 34);
    for (const s of h.of('light.b')) expect(s.cmd.hs![0]).toSatisfy((x: number) => x >= 8 && x <= 28);
    // Brightness flickers.
    expect(new Set(h.of('light.a').map((s) => s.cmd.brightness)).size).toBeGreaterThan(3);
  });

  it('aurora greens/teals/violets, ocean blues/teals', async () => {
    const h = harness([bulb('light.a', 'r1'), bulb('light.b', 'r1')]);
    h.start('aurora', ['light.a'], { speed: 1 });
    h.start('ocean', ['light.b'], { speed: 1 });
    await h.clock.advance(120_000);
    for (const s of h.of('light.a')) expect(s.cmd.hs![0]).toSatisfy((x: number) => x >= 120 && x <= 290);
    for (const s of h.of('light.b')) expect(s.cmd.hs![0]).toSatisfy((x: number) => x >= 180 && x <= 230);
  });

  it('breathe swells brightness around the same hue', async () => {
    const h = harness([bulb('light.a', 'r1', { hs: [200, 0.7], brightness: 1 })]);
    h.start('breathe', ['light.a'], { speed: 0.5, intensity: 1 });
    await h.clock.advance(30_000);
    const list = h.of('light.a');
    expect(new Set(list.map((s) => s.cmd.hs!.join()))).toEqual(new Set(['200,0.7']));
    const b = list.map((s) => s.cmd.brightness!);
    expect(Math.max(...b)).toBe(1);
    expect(Math.min(...b)).toBeLessThan(0.2);
    expect(gaps(list).every((g) => g === 5000)).toBe(true);
    expect(list[0]!.cmd.transition).toBe(4.25);
  });

  it('party hops ≥ 90° at most once a second; rainbow walks the hue across lights', async () => {
    const h = harness([bulb('light.a', 'r1'), bulb('light.b', 'r1'), bulb('light.c', 'r1'), bulb('light.d', 'r1')]);
    h.start('party', ['light.a'], { speed: 1, intensity: 0.5 });
    h.start('rainbow', ['light.b', 'light.c', 'light.d'], { speed: 0.5 });
    await h.clock.advance(20_000);
    const p = h.of('light.a');
    expect(p.length).toBeGreaterThanOrEqual(15);
    for (const g of gaps(p)) expect(g).toBeGreaterThanOrEqual(1000);
    for (let i = 1; i < p.length; i++) expect(Math.abs(hueDelta(p[i - 1]!.cmd.hs![0], p[i]!.cmd.hs![0]))).toBeGreaterThanOrEqual(89.9);
    const first = ['light.b', 'light.c', 'light.d'].map((id) => h.of(id)[0]!.cmd.hs![0]);
    expect(Math.abs(hueDelta(first[0]!, first[1]!) - 120)).toBeLessThan(1);
    expect(Math.abs(hueDelta(first[1]!, first[2]!) - 120)).toBeLessThan(1);
  });

  it('sunset glides to warm dim, turns off at the end, reports progress and stops', async () => {
    const h = harness([bulb('light.a', 'r1', { hs: [220, 0.8], brightness: 1 }), bulb('light.off', 'r1', { on: false })]);
    const progress: number[] = [];
    h.effects.on('change', (l: { params: EffectParams }[]) => l[0] && progress.push(Number(l[0].params.progress ?? 0)));
    h.start('sunset', ['light.a', 'light.off'], { durationMin: 2 });
    await h.clock.advance(119_000);
    const list = h.of('light.a');
    const b = list.map((s) => s.cmd.brightness ?? 0);
    for (let i = 1; i < b.length - 1; i++) expect(b[i]!).toBeLessThanOrEqual(b[i - 1]! + 1e-9);
    expect(list.at(-1)!.cmd.on).toBe(false);
    expect(Math.abs(hueDelta(22, list.at(-2)!.cmd.hs![0]))).toBeLessThan(3);
    expect(h.of('light.off')).toEqual([]); // off lights are left alone
    expect(progress.at(-1)).toBeGreaterThan(0.95);
    for (let i = 1; i < progress.length; i++) expect(progress[i]!).toBeGreaterThanOrEqual(progress[i - 1]!);
    await h.clock.advance(2000);
    expect(h.effects.list()).toEqual([]);
  });

  it('sunrise starts at 1 % warm and ends bright neutral', async () => {
    const h = harness([bulb('light.a', 'r1', { on: false })]);
    h.start('sunrise', ['light.a'], { durationMin: 1, intensity: 1 });
    await h.clock.advance(61_000);
    const list = h.of('light.a');
    expect(list[0]!.cmd).toMatchObject({ brightness: 0.01, hs: [15, 1] });
    expect(list.at(-1)!.cmd.brightness).toBeCloseTo(1, 1);
    expect(list.at(-1)!.cmd.hs![1]).toBeLessThan(0.2);
    expect(h.effects.list()).toEqual([]);
  });

  it('skips unavailable lights and on/off-only lights', async () => {
    const h = harness([bulb('light.a', 'r1', { available: false }), bulb('light.o', 'r1', { kind: 'onoff', caps: { colour: false, white: false, brightness: false } })]);
    h.start('party', ['light.a', 'light.o'], { speed: 1 });
    await h.clock.advance(20_000);
    expect(h.sent).toEqual([]);
    h.lights.set('light.a', { ...h.lights.get('light.a')!, available: true });
    await h.clock.advance(6000);
    expect(h.of('light.a').length).toBeGreaterThan(0);
  });

  it('stops after effectMaxHours, except drift and sync', async () => {
    const h = harness([bulb('light.a', 'r1'), bulb('light.b', 'r1')], { settings: { effectMaxHours: 0.01 } });
    h.start('breathe', ['light.a']);
    h.start('drift', ['light.b'], { lapMin: 10 });
    await h.clock.advance(40_000);
    expect(h.effects.list().map((r) => r.effect)).toEqual(['drift']);
  });
});

describe('strips', () => {
  it('bulb effects run the WLED twin natively (speed/intensity → sx/ix)', async () => {
    const h = harness([bulb('light.a', 'r1'), strip('light.s', 'r1')]);
    const twins: Record<string, string> = { candle: 'Fire 2012', ocean: 'Pacifica', aurora: 'Aurora', rainbow: 'Rainbow', party: 'Colorloop', breathe: 'Breathe' };
    for (const [effect, fx] of Object.entries(twins)) {
      h.natives.length = 0;
      h.start(effect, ['light.a', 'light.s'], { speed: 1, intensity: 0.2 });
      await h.clock.advance(10);
      expect(h.natives).toEqual([{ id: 'light.s', fx: { fx, sx: 255, ix: 51 } }]);
      expect(EFFECTS[effect]!.twin).toBe(fx);
    }
    // Params changes go to the strip again.
    const run = h.effects.list()[0]!;
    h.effects.setParams(run.runId, { speed: 0 });
    expect(h.natives.at(-1)).toEqual({ id: 'light.s', fx: { fx: 'Breathe', sx: 0, ix: 51 } });
  });

  it('fireplace/sunset/sunrise and missing twins colour the stops', async () => {
    const h = harness([strip('light.s', 'r1'), strip('light.t', 'r1', ['Solid'])]);
    h.start('fireplace', ['light.s', 'light.t'], { speed: 1, intensity: 1 });
    await h.clock.advance(10_000);
    expect(h.natives).toEqual([]);
    for (const id of ['light.s', 'light.t']) {
      const list = h.of(id);
      expect(list.length).toBeGreaterThan(2);
      for (const s of list) {
        expect(s.cmd.stops).toHaveLength(3);
        for (const [hue] of s.cmd.stops!) expect(hue).toBeLessThanOrEqual(28);
      }
    }
  });

  it('native: WLED strips only, palette by name passed on', async () => {
    const h = harness([bulb('light.a', 'r1'), strip('light.s', 'r1')]);
    const runId = h.start('native', ['light.a', 'light.s'], { fx: 'Rainbow', speed: 200, intensity: 90, palette: 'Lava' });
    await h.clock.advance(5000);
    expect(h.effects.list()[0]).toMatchObject({ runId, native: true });
    expect(h.natives).toEqual([{ id: 'light.s', fx: { fx: 'Rainbow', sx: 200, ix: 90, pal: 'Lava' } }]);
    expect(h.sent).toEqual([]);
  });

  it('a strip leaving a native run gets its stops back', async () => {
    const h = harness([strip('light.s', 'r1')]);
    const runId = h.start('native', ['light.s'], { fx: 'Rainbow' });
    await h.clock.advance(10);
    h.effects.stop(runId);
    await h.clock.advance(10);
    expect(h.of('light.s').map((s) => s.cmd.stops)).toEqual([[[0, 1], [120, 1], [240, 1]]]);
  });

  it('a strip leaving a native run while busy gets its stops back after the busy command (coalesced)', async () => {
    const STOPS = [[0, 1], [120, 1], [240, 1]];
    for (const leave of ['effectStop', 'set brightness', 'set hs', 'stops'] as const) {
      const h = harness([strip('light.s', 'r1')], { sendMs: 500 });
      const runId = h.start('native', ['light.s'], { fx: 'Rainbow' });
      await h.clock.advance(10);
      h.limiter.submit({ lightId: 'light.s', on: true }); // e.g. a power command, still in flight below
      await h.clock.advance(10);
      expect(h.limiter.busy('light.s')).toBe(true);
      // What the hub does: leave the run first, then queue the direct command.
      if (leave === 'effectStop') h.effects.stop(runId);
      else h.effects.removeLights(['light.s']);
      if (leave === 'set brightness') h.limiter.submit({ lightId: 'light.s', brightness: 0.3 });
      if (leave === 'set hs') h.limiter.submit({ lightId: 'light.s', hs: [60, 0.5] });
      if (leave === 'stops') h.limiter.submit({ lightId: 'light.s', stops: [[300, 1], [30, 1]] });
      expect(h.of('light.s')).toHaveLength(1); // only the busy command so far
      await h.clock.advance(1000);
      const after = h.of('light.s').slice(1).map((s) => s.cmd);
      expect(after, leave).toHaveLength(1); // one coalesced command behind the busy one
      const want = {
        effectStop: { stops: STOPS },
        'set brightness': { stops: STOPS, brightness: 0.3 },
        'set hs': { stops: [[60, 0.5], [120, 1], [240, 1]] },
        stops: { stops: [[300, 1], [30, 1]] },
      }[leave];
      expect(after[0], leave).toMatchObject(want);
      expect(after[0]!.hs, leave).toBeUndefined();
    }
  });
});

describe('sync', () => {
  const sensor = 'sensor.demo_palette';

  it('detects colour sources generically', () => {
    const h = harness([]);
    h.setState(sensor, 'ok', { friendly_name: 'Demo Palette', palette: ['#ff0000', '#00ff00'] });
    h.setState('sensor.hexstate', '#123456 #abcdef', {});
    h.setState('sensor.rgb', 'on', { rgb_color: [10, 20, 30] });
    h.setState('sensor.number', '123456', { unit: 'W' });
    h.setState('light.x', 'on', { rgb_color: [1, 2, 3] });
    h.setState('media_player.speaker', 'playing', { entity_picture: '/api/x', friendly_name: 'Speaker' });
    h.setState('media_player.radio', 'idle', {});
    expect(h.sources.list().map((s) => s.id).sort()).toEqual(['artwork:media_player.speaker', 'sensor:sensor.demo_palette', 'sensor:sensor.hexstate', 'sensor:sensor.rgb']);
    expect(parseColours('#fff, #000000')).toEqual([[255, 255, 255], [0, 0, 0]]);
    expect(parseColours('cafe00')).toEqual([]);
    expect(parseColours('cafe00', true)).toEqual([[202, 254, 0]]);
    // Settings: rename, hide, pin.
    h.settings.sources = { 'sensor.rgb': { hidden: true }, 'sensor.demo_palette': { name: 'Mood' }, 'input_text.colour': { pinned: true } };
    expect(h.sources.list().map((s) => `${s.id}=${s.name}`)).toEqual([
      'sensor:input_text.colour=input_text.colour',
      'sensor:sensor.demo_palette=Mood',
      'sensor:sensor.hexstate=sensor.hexstate',
      'artwork:media_player.speaker=Speaker',
    ]);
  });

  it('change: sensor palette → lights and strip stops, again on every new palette', async () => {
    const h = harness([bulb('light.a', 'r1'), bulb('light.b', 'r1'), strip('light.s', 'r1')]);
    h.setState(sensor, 'ok', { palette: ['#ff0000', '#00ff00', '#0000ff'] });
    h.start('sync', ['light.a', 'light.b', 'light.s'], { sourceId: `sensor:${sensor}`, range: 'true', maxSat: 1, cap: 1, method: 'change', transitionS: 3, pauseWhenPaused: true });
    await h.clock.advance(10);
    expect(h.of('light.a')[0]!.cmd).toMatchObject({ hs: [0, 1], brightness: 1, transition: 3 });
    expect(h.of('light.b')[0]!.cmd.hs).toEqual([120, 1]);
    expect(h.of('light.s')[0]!.cmd.stops).toEqual([[240, 1], [0, 1], [120, 1]]);
    await h.clock.advance(10_000);
    expect(h.of('light.a')).toHaveLength(1); // nothing new, nothing sent
    h.setState(sensor, 'ok', { palette: ['#ffff00'] });
    await h.clock.advance(1000);
    expect(h.of('light.a').at(-1)!.cmd.hs).toEqual([60, 1]);
    expect(h.of('light.b').at(-1)!.cmd.hs).toEqual([60, 1]);
  });

  it('interval re-sends every everyS (moving the colours along); smooth glides', async () => {
    const h = harness([bulb('light.a', 'r1'), bulb('light.b', 'r1')]);
    h.setState(sensor, 'ok', { palette: ['#ff0000', '#0000ff'] });
    const runId = h.start('sync', ['light.a', 'light.b'], { sourceId: `sensor:${sensor}`, range: 'true', method: 'interval', everyS: 5, transitionS: 1 });
    await h.clock.advance(10_500);
    expect(h.of('light.a').map((s) => s.cmd.hs![0])).toEqual([0, 240, 0]);
    h.effects.setParams(runId, { method: 'smooth', everyS: 8 });
    const before = h.of('light.a').length;
    await h.clock.advance(20_000);
    const smooth = h.of('light.a').slice(before);
    expect(smooth.length).toBeGreaterThanOrEqual(8);
    for (const g of gaps(smooth)) expect(g).toBeGreaterThanOrEqual(2000);
    // Passes through in-between hues (red → blue the short way: via magenta).
    expect(smooth.some((s) => s.cmd.hs![0] > 250 && s.cmd.hs![0] < 355)).toBe(true);
  });

  it('range, maxSat and brightness cap', () => {
    const red = transform([255, 0, 0], { range: 'true', maxSat: 1, cap: 1 });
    expect(red).toMatchObject({ hs: [0, 1], brightness: 1 });
    const soft = transform([255, 0, 0], { range: 'softened', maxSat: 1, cap: 1 });
    const pastel = transform([255, 0, 0], { range: 'pastel', maxSat: 1, cap: 1 });
    expect(soft.hs[1]).toBeLessThan(0.9);
    expect(pastel.hs[1]).toBeLessThan(soft.hs[1]);
    expect(pastel.hs[1]).toBeGreaterThan(0.3);
    expect(transform([255, 0, 0], { range: 'true', maxSat: 0.4, cap: 1 }).hs[1]).toBe(0.4);
    expect(transform([255, 0, 0], { range: 'true', maxSat: 1, cap: 0.3 }).brightness).toBeCloseTo(0.3);
    // Dark colours keep some light, under the cap.
    expect(transform([20, 0, 0], { range: 'true', maxSat: 1, cap: 0.5 }).brightness).toBeCloseTo(0.125);
  });

  it('artwork: picture → 5-colour palette, cached by URL; pauseWhenPaused holds', async () => {
    const fetched: string[] = [];
    const pics = new Map([['/p/1', makePicture(DEMO_BANDS)], ['/p/2', makePicture([{ rgb: [250, 200, 20], share: 1 }], 'jpeg')]]);
    const h = harness([bulb('light.a', 'r1')], { fetchImage: async (url) => (fetched.push(url), pics.get(url)!) });
    const sp = 'media_player.speaker';
    h.setState(sp, 'playing', { entity_picture: '/p/1' });
    h.start('sync', ['light.a'], { sourceId: `artwork:${sp}`, range: 'true', method: 'change', pauseWhenPaused: true });
    await h.sources.idle();
    await h.clock.advance(10);
    const pal = h.sources.palette(`artwork:${sp}`)!;
    expect(pal.colours.slice(0, 3)).toEqual([[220, 40, 40], [40, 60, 200], [40, 180, 90]]);
    expect(h.of('light.a').at(-1)!.cmd.hs![0]).toBeCloseTo(rgbToHsv([220, 40, 40])[0], 0);
    // Paused: a new picture is fetched but not shown until playing again.
    h.setState(sp, 'paused', { entity_picture: '/p/2' });
    await h.sources.idle();
    await h.clock.advance(3000);
    const n = h.of('light.a').length;
    expect(n).toBe(1);
    h.setState(sp, 'playing', { entity_picture: '/p/2' });
    await h.clock.advance(1000);
    expect(h.of('light.a')).toHaveLength(2);
    expect(Math.abs(hueDelta(h.of('light.a')[1]!.cmd.hs![0], rgbToHsv([250, 200, 20])[0]))).toBeLessThan(4);
    // Back to the first picture: from the cache.
    h.setState(sp, 'playing', { entity_picture: '/p/1' });
    await h.clock.advance(1000);
    expect(fetched).toEqual(['/p/1', '/p/2']);
    expect(h.of('light.a')).toHaveLength(3);
  });
});

describe('interplay and safety', () => {
  it('lights leaving a run get no more steps; empty runs stop; a new run takes lights over', async () => {
    const h = harness([bulb('light.a', 'r1'), bulb('light.b', 'r1')]);
    h.start('party', ['light.a', 'light.b'], { speed: 1 });
    await h.clock.advance(3000);
    h.effects.removeLights(['light.a']); // what the hub does for set/setMany/stops/power off/scene
    const a = h.of('light.a').length;
    await h.clock.advance(5000);
    expect(h.of('light.a')).toHaveLength(a);
    expect(h.of('light.b').length).toBeGreaterThan(4);
    const second = h.start('breathe', ['light.b']);
    expect(h.effects.list().map((r) => r.runId)).toEqual([second]); // party lost its last light
    const b = h.of('light.b').length;
    await h.clock.advance(10_000);
    const after = h.of('light.b').slice(b);
    expect(after.every((s) => s.cmd.hs?.[0] === 0)).toBe(true); // breathe keeps the hue, no party hops
  });

  it('global cap: ≤ 8 commands/s across non-WLED lights, fairly shared; WLED is not counted', async () => {
    const bulbs = Array.from({ length: 20 }, (_, i) => bulb(`light.b${i}`, `r${i % 4}`));
    const strips = Array.from({ length: 3 }, (_, i) => strip(`light.s${i}`, 'r0', ['Solid']));
    const h = harness([...bulbs, ...strips]);
    h.start('party', [...bulbs, ...strips].map((l) => l.id), { speed: 1 });
    await h.clock.advance(10_000);
    const capped = h.sent.filter((s) => !s.cmd.lightId.startsWith('light.s'));
    for (const s of capped) expect(capped.filter((x) => x.t > s.t - 1000 && x.t <= s.t).length).toBeLessThanOrEqual(8);
    expect(capped.length).toBeGreaterThanOrEqual(70);
    for (const b of bulbs) expect(h.of(b.id).length).toBeGreaterThanOrEqual(3);
    for (const s of strips) expect(h.of(s.id).length).toBeGreaterThanOrEqual(9);
  });

  it('persists runs and resumes them after a restart', async () => {
    const clock = new FakeClock();
    const h = harness([bulb('light.a', 'r1')], { clock });
    const runId = h.start('drift', ['light.a'], { lapMin: 5, spread: 'together' });
    h.start('sunset', ['light.a'], { durationMin: 1 }); // takes the light over
    const sunset = h.effects.list()[0]!;
    await clock.advance(5000);
    const saved = h.persisted.at(-1)!;
    expect(saved).toEqual([{ ...sunset, params: { durationMin: 1 }, startedAt: 0 }]);
    expect(runId).not.toBe(sunset.runId);
    h.engine.close();
    // "Restart": a new engine on the same lights, 10 s later.
    await clock.advance(10_000);
    const r = harness([bulb('light.a', 'r1', { brightness: 0.5 })], { clock, saved });
    expect(r.effects.list().map((x) => x.runId)).toEqual([sunset.runId]);
    await clock.advance(10);
    expect(r.of('light.a').length).toBe(1);
    await clock.advance(50_000);
    expect(r.effects.list()).toEqual([]); // finished on the original schedule
    expect(r.of('light.a').at(-1)!.cmd.on).toBe(false);
    // Too old or unknown runs are dropped.
    const old = harness([bulb('light.a', 'r1')], { clock, saved: [{ ...saved[0]!, startedAt: clock.now() - 7 * 3_600_000 }, { ...saved[0]!, runId: 'x', effect: 'nope' }] });
    expect(old.effects.list()).toEqual([]);
  });
});
