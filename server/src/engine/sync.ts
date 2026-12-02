// Colour sync maths: source colours → light colours (range, max saturation, brightness cap) and assignment of
// N colours to lights and strip stops.
import type { EffectParams, Hs } from '../protocol.js';
import { clamp, clamp01, hslToRgb, hueToKelvin, lerp, lerpHue, rgbToHsl, rgbToHsv, type Rgb } from './colour.js';
import { num, type Colour } from './builtins.js';

export type Range = 'true' | 'softened' | 'pastel';

export interface SyncColour extends Colour {
  brightness: number;
}

/** Saturation factor and how far lightness is lifted towards white, per range. */
const RANGES: Record<Range, { sat: number; lift: number }> = {
  true: { sat: 1, lift: 0 },
  softened: { sat: 0.75, lift: 0.15 },
  pastel: { sat: 0.5, lift: 0.35 },
};

/** Dark colours still give some light. */
export const MIN_SYNC_BRIGHTNESS = 0.25;

export interface SyncOptions {
  range: Range;
  maxSat: number;
  cap: number;
}

export function syncOptions(p: EffectParams): SyncOptions {
  const range: Range = p.range === 'true' || p.range === 'pastel' ? p.range : 'softened';
  return { range, maxSat: clamp01(num(p.maxSat, 1)), cap: clamp01(num(p.cap, 1)) };
}

/** One source colour → the colour a light shows: range transform in HSL, then max saturation and brightness cap. */
export function transform(c: Rgb, o: SyncOptions): SyncColour {
  const r = RANGES[o.range];
  const [h, s, l] = rgbToHsl(c);
  const rgb = hslToRgb(h, clamp01(s * r.sat), clamp01(l + (1 - l) * r.lift));
  const [, sv, v] = rgbToHsv(rgb);
  const hs: Hs = [h, Math.min(sv, o.maxSat)];
  return { hs, kelvin: hueToKelvin(h), brightness: o.cap * clamp(v, MIN_SYNC_BRIGHTNESS, 1) };
}

/** Colour for stop k of light i: the palette goes round the lights, and along a strip's stops. */
export function assign<T>(colours: T[], lightIndex: number, stop: number, shift = 0): T {
  return colours[(((lightIndex + stop + shift) % colours.length) + colours.length) % colours.length]!;
}

/** Smooth method: position along the palette (fractional) → interpolated colour. */
export function between(colours: SyncColour[], pos: number): SyncColour {
  const n = colours.length;
  const a = Math.floor(pos);
  const f = pos - a;
  const x = colours[((a % n) + n) % n]!;
  const y = colours[(((a + 1) % n) + n) % n]!;
  const hs: Hs = [lerpHue(x.hs[0], y.hs[0], f), lerp(x.hs[1], y.hs[1], f)];
  return { hs, kelvin: Math.round(lerp(x.kelvin ?? 2700, y.kelvin ?? 2700, f)), brightness: lerp(x.brightness, y.brightness, f) };
}
