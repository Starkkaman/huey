import { describe, expect, it } from 'vitest';
import type { DriverCommand } from '../src/drivers/types.js';
import { mergeCommand, RateLimiter } from '../src/limiter.js';
import { FakeClock, flush } from './fake-clock.js';

function setup(interval = 400) {
  const clock = new FakeClock();
  const sent: { at: number; cmd: DriverCommand }[] = [];
  const errors: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  /** Each send stays in flight until the test resolves it (or auto-resolves when `auto` is true). */
  const open: (() => void)[] = [];
  const fail: ((e: Error) => void)[] = [];
  let auto = true;
  const limiter = new RateLimiter({
    clock,
    intervalFor: () => interval,
    onError: (cmd, err) => errors.push(`${cmd.lightId}: ${err.message}`),
    send: (cmd) => {
      sent.push({ at: clock.now(), cmd: structuredClone(cmd) });
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise<void>((resolve, reject) => {
        const done = () => {
          inFlight--;
          resolve();
        };
        if (auto) queueMicrotask(done);
        else {
          open.push(done);
          fail.push((e) => {
            inFlight--;
            reject(e);
          });
        }
      });
    },
  });
  return {
    clock,
    limiter,
    sent,
    errors,
    open,
    fail,
    manual: () => (auto = false),
    maxInFlight: () => maxInFlight,
  };
}

describe('RateLimiter', () => {
  it('sends the first command at once with a transition of about the interval', async () => {
    const t = setup();
    t.limiter.submit({ lightId: 'light.a', hs: [10, 0.5] });
    await flush();
    expect(t.sent).toEqual([{ at: 0, cmd: { lightId: 'light.a', hs: [10, 0.5], transition: 0.4, autoTransition: true } }]);
  });

  it('keeps an explicit transition', async () => {
    const t = setup();
    t.limiter.submit({ lightId: 'light.a', brightness: 1, transition: 0 });
    await flush();
    expect(t.sent[0]?.cmd.transition).toBe(0);
    expect(t.sent[0]?.cmd.autoTransition).toBeUndefined();
  });

  it('coalesces a burst to the latest wanted state and respects the min interval', async () => {
    const t = setup();
    t.limiter.submit({ lightId: 'light.a', hs: [10, 0.5], brightness: 0.2 });
    await flush();
    for (let i = 1; i <= 10; i++) {
      await t.clock.advance(33); // a 30 fps drag
      t.limiter.submit({ lightId: 'light.a', hs: [10 + i, 0.5], ...(i === 2 ? { brightness: 0.7 } : {}) });
    }
    await t.clock.advance(1000);
    expect(t.sent.map((s) => s.at)).toEqual([0, 400]);
    // Fields from earlier queued frames are kept; the hue is the latest.
    expect(t.sent[1]?.cmd).toEqual({ lightId: 'light.a', hs: [20, 0.5], brightness: 0.7, transition: 0.4, autoTransition: true });
  });

  it('spaces sends to one light by the interval but runs lights independently', async () => {
    const t = setup(400);
    for (let i = 0; i < 30; i++) {
      t.limiter.submit({ lightId: 'light.a', brightness: i / 30 });
      t.limiter.submit({ lightId: 'light.b', brightness: i / 30 });
      await t.clock.advance(50);
    }
    await t.clock.advance(1000);
    const times = (id: string) => t.sent.filter((s) => s.cmd.lightId === id).map((s) => s.at);
    for (const id of ['light.a', 'light.b']) {
      const ts = times(id);
      expect(ts[0]).toBe(0);
      for (let i = 1; i < ts.length; i++) expect(ts[i]! - ts[i - 1]!).toBeGreaterThanOrEqual(400);
      expect(ts.length).toBeLessThanOrEqual(5);
    }
    // The last wanted value always arrives.
    expect(t.sent.filter((s) => s.cmd.lightId === 'light.a').at(-1)?.cmd.brightness).toBeCloseTo(29 / 30);
  });

  it('never has two commands in flight for one light', async () => {
    const t = setup(100);
    t.manual();
    t.limiter.submit({ lightId: 'light.a', brightness: 0.1 });
    await t.clock.advance(500);
    t.limiter.submit({ lightId: 'light.a', brightness: 0.2 });
    t.limiter.submit({ lightId: 'light.a', brightness: 0.3 });
    await t.clock.advance(500);
    expect(t.sent).toHaveLength(1);
    expect(t.limiter.pending('light.a')).toMatchObject({ brightness: 0.3 });
    t.open.shift()!();
    await t.clock.advance(1);
    expect(t.sent).toHaveLength(2);
    expect(t.sent[1]?.cmd.brightness).toBe(0.3);
    expect(t.maxInFlight()).toBe(1);
  });

  it('reports failures and keeps the queue going', async () => {
    const t = setup(100);
    t.manual();
    t.limiter.submit({ lightId: 'light.a', brightness: 0.1 });
    await flush();
    t.limiter.submit({ lightId: 'light.a', brightness: 0.5 });
    t.fail.shift()!(new Error('boom'));
    await t.clock.advance(200);
    expect(t.errors).toEqual(['light.a: boom']);
    expect(t.sent.map((s) => s.cmd.brightness)).toEqual([0.1, 0.5]);
  });

  it('survives a send that throws synchronously', async () => {
    const clock = new FakeClock();
    const errors: string[] = [];
    let n = 0;
    const limiter = new RateLimiter({
      clock,
      intervalFor: () => 10,
      onError: (_c, e) => errors.push(e.message),
      send: () => {
        if (n++ === 0) throw new Error('sync');
        return Promise.resolve();
      },
    });
    limiter.submit({ lightId: 'light.a', on: true });
    limiter.submit({ lightId: 'light.a', on: false });
    await clock.advance(50);
    expect(errors).toEqual(['sync']);
    expect(n).toBe(2);
  });

  it('reads the interval at send time (settings override)', async () => {
    let interval = 400;
    const clock = new FakeClock();
    const at: number[] = [];
    const limiter = new RateLimiter({ clock, intervalFor: () => interval, onError: () => {}, send: async () => void at.push(clock.now()) });
    limiter.submit({ lightId: 'light.a', brightness: 0.1 });
    await flush();
    interval = 1000;
    limiter.submit({ lightId: 'light.a', brightness: 0.2 });
    await clock.advance(2000);
    expect(at).toEqual([0, 1000]);
  });
});

describe('mergeCommand', () => {
  it('off replaces, values after off turn the light back on, hs and kelvin exclude each other', () => {
    const a: DriverCommand = { lightId: 'l', hs: [1, 1], brightness: 0.5 };
    expect(mergeCommand(a, { lightId: 'l', on: false })).toEqual({ lightId: 'l', on: false });
    expect(mergeCommand({ lightId: 'l', on: false }, { lightId: 'l', brightness: 0.3 })).toEqual({ lightId: 'l', brightness: 0.3 });
    expect(mergeCommand(a, { lightId: 'l', kelvin: 3000 })).toEqual({ lightId: 'l', kelvin: 3000, brightness: 0.5 });
    expect(mergeCommand({ lightId: 'l', kelvin: 3000 }, { lightId: 'l', hs: [2, 0.5], kelvin: undefined })).toEqual({ lightId: 'l', hs: [2, 0.5] });
    expect(
      mergeCommand({ lightId: 'g', perMember: { a: { hs: [1, 1] }, b: { hs: [2, 1] } } }, { lightId: 'g', perMember: { b: { brightness: 1 } } }),
    ).toEqual({ lightId: 'g', perMember: { a: { hs: [1, 1] }, b: { hs: [2, 1], brightness: 1 } } });
  });

  it('a newer colour on queued stops becomes stop 1; newer stops replace them', () => {
    const st: DriverCommand = { lightId: 's', stops: [[0, 1], [120, 1], [240, 1]] };
    expect(mergeCommand(st, { lightId: 's', hs: [60, 0.5], brightness: 0.4 })).toEqual({ lightId: 's', stops: [[60, 0.5], [120, 1], [240, 1]], brightness: 0.4 });
    expect(mergeCommand(st, { lightId: 's', stops: [[10, 1]], hs: [60, 0.5] })).toEqual({ lightId: 's', stops: [[10, 1]], hs: [60, 0.5] });
    expect(mergeCommand(st, { lightId: 's', brightness: 0.2 })).toEqual({ ...st, brightness: 0.2 });
  });
});
