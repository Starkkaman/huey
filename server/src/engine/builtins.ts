// Effect definitions (docs/PROTOCOL.md → Effect params): drift and the built-ins. Each one is a pure function of
// (params, light context, target time) → one step: the colour per stop (1 for bulbs), brightness, and how long
// until the next step. The engine sends each step with a transition ≈ the gap, so bulbs glide between sparse
// updates. Steps are computed for the END of the gap (where the transition lands).
import type { EffectParams, Hs } from '../protocol.js';
import { clamp, clamp01, hueToKelvin, kelvinToHs, lerp, lerpHue, wrapHue } from './colour.js';

/** A colour for one light or stop: hs for colour lights; kelvin is used by white-only lights. */
export interface Colour {
  hs: Hs;
  kelvin?: number;
}

export interface LightStart {
  on: boolean;
  /** 0..1 (last known, also when off). */
  brightness: number;
  hs?: Hs;
  kelvin?: number;
  /** Strip stops at the start (strips only). */
  stops?: Hs[];
}

export interface LightCtx {
  /** Position of the light in the run and the number of lights. */
  index: number;
  count: number;
  /** Room position (for staggered drift) and number of rooms in the run. */
  group: number;
  groups: number;
  start: LightStart;
  /** Number of colours to produce: strip stops, or 1. */
  stops: number;
  /** Per-light random source (seeded per run + light). */
  rnd: () => number;
  /** Per-light scratch state kept between steps. */
  mem: Record<string, number>;
  /** Run progress (0..1) when the light started (sunset/sunrise resume part-way). */
  p0: number;
}

export interface Step {
  /** One colour per stop (length = ctx.stops); absent = leave the colour alone. */
  colours?: Colour[];
  brightness?: number;
  /** Turn the light off (sunset's end). */
  off?: boolean;
  /** Override of the transition (seconds); default = the gap. */
  transitionS?: number;
}

export interface EffectDef {
  /** Wanted ms between steps for this light (the engine applies the floors). */
  gapMs(p: EffectParams, l: LightCtx): number;
  /** Lowest gap for this effect (Zigbee-friendly). */
  floorMs: number;
  /**
   * Step that should be reached at `t` ms after the light started (`runT` after the run started; `progress`
   * 0..1 for timed effects).
   */
  step(p: EffectParams, l: LightCtx, t: number, progress: number): Step;
  /** Timed effects (sunset/sunrise): total ms; the run stops when it is over. */
  durationMs?(p: EffectParams): number;
  /** Transition = gap × this (default 1). */
  transitionFactor?: number;
  /** Lights that are off at the start are left alone (sunset). */
  skipOff?: boolean;
  /** WLED effect run natively on strips (by name), docs/PROTOCOL.md. */
  twin?: string;
}

export const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const speedOf = (p: EffectParams) => clamp01(num(p.speed, 0.5));
const intensityOf = (p: EffectParams) => clamp01(num(p.intensity, 0.5));
const TAU = Math.PI * 2;

/** Brightness an effect works around: the light's own when on, else a pleasant default. */
const baseBrightness = (l: LightCtx, d = 0.8) => (l.start.on ? Math.max(0.15, l.start.brightness) : d);

const colour = (h: number, s: number, kelvin?: number): Colour => {
  const hs: Hs = [wrapHue(h), clamp01(s)];
  return { hs, kelvin: kelvin ?? hueToKelvin(hs[0]) };
};

const each = (l: LightCtx, fn: (k: number, n: number) => Colour): Colour[] => Array.from({ length: l.stops }, (_, k) => fn(k, l.stops));

/** The light's own colour(s) at the start: stops for strips, else hs (or a warm white). */
function startColours(l: LightCtx): Colour[] {
  const base: Colour = l.start.hs
    ? { hs: l.start.hs, ...(l.start.kelvin !== undefined ? { kelvin: l.start.kelvin } : {}) }
    : l.start.kelvin !== undefined
      ? { hs: kelvinToHs(l.start.kelvin), kelvin: l.start.kelvin }
      : colour(30, 0.6, 2700);
  if (l.stops <= 1) return [base];
  const stops = l.start.stops?.length ? l.start.stops : [base.hs];
  return each(l, (k) => ({ hs: stops[k % stops.length]! }));
}

export const LAP_MIN = 1;
export const LAP_MAX = 120;

const drift: EffectDef = {
  floorMs: 2000,
  // One step per degree at most; the floors (2 s, the light's interval) make longer steps for fast laps.
  gapMs: (p) => (clamp(num(p.lapMin, 20), LAP_MIN, LAP_MAX) * 60000) / 360,
  step(p, l, t) {
    const lap = clamp(num(p.lapMin, 20), LAP_MIN, LAP_MAX) * 60000;
    const offset = p.spread === 'staggered' && l.groups > 1 ? (-360 * l.group) / l.groups : 0;
    const deg = (360 * t) / lap + offset;
    return {
      colours: startColours(l).map((c) => {
        // Pale or white lights drift with a usable saturation.
        const hs: Hs = [wrapHue(c.hs[0] + deg), Math.max(c.hs[1], 0.35)];
        return { hs, kelvin: hueToKelvin(hs[0]) };
      }),
    };
  },
};

const breathe: EffectDef = {
  floorMs: 2000,
  twin: 'Breathe',
  // One command per half breath: up, then down, each with a transition as long as the half.
  gapMs: (p) => lerp(16000, 4000, speedOf(p)) / 2,
  step(p, l) {
    const hi = baseBrightness(l);
    const lo = Math.max(0.03, hi * (1 - (0.25 + 0.65 * intensityOf(p))));
    l.mem.up = l.mem.up ? 0 : 1;
    return { colours: startColours(l), brightness: l.mem.up ? hi : lo };
  },
};

function flicker(deep: boolean): EffectDef {
  return {
    floorMs: 1500,
    transitionFactor: 0.8, // glide most of the gap, then hold: a soft flicker without flooding
    ...(deep ? {} : { twin: 'Fire 2012' }),
    gapMs: (p, l) => lerp(3000, 1500, speedOf(p)) * (deep ? 0.7 + 0.6 * l.rnd() : 0.8 + 0.4 * l.rnd()),
    step(p, l, t) {
      const i = intensityOf(p);
      const base = baseBrightness(l, 0.6);
      let b = base * (1 - (deep ? 0.55 : 0.35) * i * l.rnd());
      if (deep) {
        // Slow per-bulb swell under the flicker, each bulb with its own phase.
        l.mem.phase ??= l.rnd() * TAU;
        b *= 1 - 0.15 * i * (0.5 + 0.5 * Math.sin((TAU * t) / 7000 + l.mem.phase));
      }
      const colours = each(l, () =>
        deep
          ? colour(8 + 20 * l.rnd(), 0.85 + 0.15 * l.rnd(), 1800 + 300 * l.rnd())
          : colour(24 + 10 * l.rnd(), 0.7 + 0.15 * l.rnd(), 1800 + 600 * l.rnd()),
      );
      return { colours, brightness: clamp(b, 0.03, 1) };
    },
  };
}

const AURORA = [120, 150, 170, 185, 275, 290];
const aurora: EffectDef = {
  floorMs: 3000,
  twin: 'Aurora',
  gapMs: (p) => lerp(6000, 3000, speedOf(p)),
  step(p, l, t) {
    const stepMs = lerp(40000, 10000, speedOf(p));
    const colours = each(l, (k, n) => {
      const pos = t / stepMs + (l.index + k / n) * 1.7;
      const a = Math.floor(pos);
      const h = lerpHue(AURORA[a % AURORA.length]!, AURORA[(a + 1) % AURORA.length]!, pos - a);
      return colour(h, 0.75 + 0.15 * Math.sin((TAU * t) / (stepMs * 2) + l.index));
    });
    const wave = 0.5 + 0.5 * Math.sin((TAU * t) / (stepMs * 1.3) + l.index);
    return { colours, brightness: clamp(baseBrightness(l) * (1 - 0.35 * intensityOf(p) * wave), 0.05, 1) };
  },
};

const ocean: EffectDef = {
  floorMs: 2000,
  twin: 'Pacifica',
  gapMs: (p) => lerp(30000, 8000, speedOf(p)) / 8,
  step(p, l, t) {
    const period = lerp(30000, 8000, speedOf(p));
    const phaseOf = (k: number, n: number) => t / period + (l.index + k / n) / Math.max(1, l.count);
    const colours = each(l, (k, n) => {
      const ph = phaseOf(k, n);
      return colour(205 + 25 * Math.sin(TAU * ph), 0.8 + 0.15 * Math.sin(TAU * ph + 1));
    });
    const wave = 0.5 + 0.5 * Math.sin(TAU * phaseOf(0, 1));
    return { colours, brightness: clamp(baseBrightness(l) * (1 - 0.45 * intensityOf(p) * wave), 0.05, 1) };
  },
};

const party: EffectDef = {
  floorMs: 1000, // at most one hop per second per light
  twin: 'Colorloop',
  gapMs: (p) => lerp(4000, 1000, speedOf(p)),
  step(p, l) {
    const colours = each(l, (k) => {
      const key = `hue${k}`;
      const prev = l.mem[key] ?? l.rnd() * 360;
      const h = wrapHue(prev + 90 + 180 * l.rnd()); // a real hop: at least 90° away
      l.mem[key] = h;
      return colour(h, 0.9 + 0.1 * l.rnd());
    });
    return { colours, brightness: baseBrightness(l, 0.9), transitionS: lerp(0.8, 0.2, intensityOf(p)) };
  },
};

const rainbow: EffectDef = {
  floorMs: 2000,
  twin: 'Rainbow',
  gapMs: (p) => lerp(120000, 15000, speedOf(p)) / 36,
  step(p, l, t) {
    const period = lerp(120000, 15000, speedOf(p));
    const colours = each(l, (k, n) => colour(360 * (t / period + (l.index + k / n) / Math.max(1, l.count)), 0.6 + 0.4 * intensityOf(p)));
    return { colours };
  },
};

const durationOf = (p: EffectParams) => clamp(num(p.durationMin, 30), 1, 120) * 60000;
/** Timed effects: about 150 steps over the duration, between 2 and 30 s apart. */
const timedGap = (p: EffectParams) => clamp(durationOf(p) / 150, 2000, 30000);
/** Progress of this light's own part: from where it joined (p0) to the end. */
const partOf = (l: LightCtx, progress: number) => (l.p0 >= 1 ? 1 : clamp01((progress - l.p0) / (1 - l.p0)));

const WARM_DIM: Colour = { hs: [22, 0.9], kelvin: 2000 };
const SUNSET_LOW = 0.04;

const sunset: EffectDef = {
  floorMs: 2000,
  skipOff: true,
  durationMs: durationOf,
  gapMs: timedGap,
  step(_p, l, _t, progress) {
    if (progress >= 1) return { off: true };
    const q = partOf(l, progress);
    const ease = q * q * (3 - 2 * q);
    const colours = startColours(l).map((c) => ({
      hs: [lerpHue(c.hs[0], WARM_DIM.hs[0], ease), lerp(c.hs[1], WARM_DIM.hs[1], ease)] as Hs,
      kelvin: Math.round(lerp(c.kelvin ?? 2700, WARM_DIM.kelvin!, ease)),
    }));
    return { colours, brightness: lerp(Math.max(SUNSET_LOW, l.start.brightness), SUNSET_LOW, ease) };
  },
};

const sunrise: EffectDef = {
  floorMs: 2000,
  durationMs: durationOf,
  gapMs: timedGap,
  step(p, l, _t, progress) {
    const top = 0.6 + 0.4 * intensityOf(p);
    const neutral: Colour = { hs: [38, 0.12], kelvin: 4000 };
    const first: Colour = { hs: [15, 1], kelvin: 2000 };
    if (!l.mem.lit) {
      // Start from (almost) off: deep warm at 1 %, quickly.
      l.mem.lit = 1;
      if (progress < 0.05) return { colours: each(l, () => first), brightness: 0.01, transitionS: 1 };
    }
    const q = progress;
    let c: Colour;
    let b: number;
    if (q < 0.35) {
      const a = q / 0.35;
      c = { hs: [lerpHue(first.hs[0], WARM_DIM.hs[0], a), lerp(first.hs[1], 0.85, a)], kelvin: 2000 };
      b = lerp(0.01, 0.15, a);
    } else {
      const a = clamp01((q - 0.35) / 0.65);
      c = { hs: [lerpHue(WARM_DIM.hs[0], neutral.hs[0], a), lerp(0.85, neutral.hs[1], a)], kelvin: Math.round(lerp(2000, 4000, a)) };
      b = lerp(0.15, top, a);
    }
    return { colours: each(l, () => c), brightness: b };
  },
};

export const EFFECTS: Record<string, EffectDef> = {
  drift,
  breathe,
  candle: flicker(false),
  fireplace: flicker(true),
  aurora,
  ocean,
  sunset,
  sunrise,
  party,
  rainbow,
};

/** Effects started with `effectStart` that the engine knows (drift, built-ins, sync, native). */
export const EFFECT_NAMES = [...Object.keys(EFFECTS), 'sync', 'native'];
