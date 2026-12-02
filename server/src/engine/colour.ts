// Colour maths for the engine (wire units: hue 0..360, saturation 0..1; rgb 0..255).
import type { Hs } from '../protocol.js';

export type Rgb = [number, number, number];

export const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
export const clamp01 = (x: number) => clamp(x, 0, 1);
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const wrapHue = (h: number) => ((h % 360) + 360) % 360;

/** Hue interpolation the short way round. */
export function lerpHue(a: number, b: number, t: number): number {
  const d = ((b - a + 540) % 360) - 180;
  return wrapHue(a + d * t);
}

/** Signed shortest hue distance a → b (−180..180). */
export const hueDelta = (a: number, b: number) => ((b - a + 540) % 360) - 180;

export function rgbToHsv([r, g, b]: Rgb): [number, number, number] {
  const R = r / 255, G = g / 255, B = b / 255;
  const max = Math.max(R, G, B), min = Math.min(R, G, B), d = max - min;
  let h = 0;
  if (d > 0) {
    if (max === R) h = 60 * (((G - B) / d) % 6);
    else if (max === G) h = 60 * ((B - R) / d + 2);
    else h = 60 * ((R - G) / d + 4);
  }
  return [wrapHue(h), max === 0 ? 0 : d / max, max];
}

export function hsvToRgb(h: number, s: number, v: number): Rgb {
  const f = (n: number) => {
    const k = (n + h / 60) % 6;
    return 255 * v * (1 - s * Math.max(0, Math.min(k, 4 - k, 1)));
  };
  return [f(5), f(3), f(1)];
}

export function rgbToHsl([r, g, b]: Rgb): [number, number, number] {
  const R = r / 255, G = g / 255, B = b / 255;
  const max = Math.max(R, G, B), min = Math.min(R, G, B), l = (max + min) / 2, d = max - min;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  return [rgbToHsv([r, g, b])[0], clamp01(s), l];
}

export function hslToRgb(h: number, s: number, l: number): Rgb {
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    return 255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
  };
  return [f(0), f(8), f(4)];
}

/** Black body colour (Tanner Helland's fit) as rgb. */
export function kelvinToRgb(kelvin: number): Rgb {
  const t = clamp(kelvin, 1000, 40000) / 100;
  const r = t <= 66 ? 255 : 329.698727446 * (t - 60) ** -0.1332047592;
  const g = t <= 66 ? 99.4708025861 * Math.log(t) - 161.1195681661 : 288.1221695283 * (t - 60) ** -0.0755148492;
  const b = t >= 66 ? 255 : t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307;
  return [clamp(r, 0, 255), clamp(g, 0, 255), clamp(b, 0, 255)];
}

export function kelvinToHs(kelvin: number): Hs {
  const [h, s] = rgbToHsv(kelvinToRgb(kelvin));
  return [h, s];
}

/** Warmth of a hue as a colour temperature, for white-only lights (orange ≈ 2000 K, cyan/blue ≈ 6500 K). */
export function hueToKelvin(h: number): number {
  const d = Math.abs(hueDelta(30, h)); // 0 at orange, 180 at blue-ish
  return Math.round(lerp(2000, 6500, d / 180));
}

const HEX = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i;

export function hexToRgb(s: string): Rgb | undefined {
  const m = HEX.exec(s.trim());
  if (!m) return undefined;
  let x = m[1]!;
  if (x.length === 3) x = [...x].map((c) => c + c).join('');
  return [parseInt(x.slice(0, 2), 16), parseInt(x.slice(2, 4), 16), parseInt(x.slice(4, 6), 16)];
}

export function rgbHex(c: Rgb): string {
  return '#' + c.map((x) => Math.round(clamp(x, 0, 255)).toString(16).padStart(2, '0')).join('');
}

const isTriplet = (v: unknown): v is Rgb =>
  Array.isArray(v) && v.length >= 3 && v.length <= 4 && v.slice(0, 3).every((x) => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 255);

/**
 * Generic colour detector: '#rrggbb' / '#rgb' strings (also several in one string, comma or space separated, or a
 * JSON list), [r, g, b] triplets, {r, g, b} objects, and lists of any of these. Anything else gives [].
 */
export function parseColours(v: unknown, loose = false, depth = 0): Rgb[] {
  if (depth > 3 || v === null || v === undefined) return [];
  if (typeof v === 'string') {
    const s = v.trim();
    if (s.startsWith('[') || s.startsWith('{')) {
      try {
        return parseColours(JSON.parse(s), loose, depth + 1);
      } catch {
        return [];
      }
    }
    const parts = s.split(/[\s,;]+/).filter(Boolean);
    if (!parts.length || parts.length > 32) return [];
    const out = parts.map(hexToRgb);
    // Only when every part is a colour (so free text never counts). Without '#' only 6 hex digits, and only
    // under a colour-ish attribute name (loose), so a numeric state like "123" is never a colour.
    const ok = parts.every((p, i) => out[i] && (p.startsWith('#') || (loose && p.length === 6)));
    return ok ? (out as Rgb[]) : [];
  }
  if (isTriplet(v)) return [[v[0], v[1], v[2]]];
  if (Array.isArray(v)) return v.slice(0, 32).flatMap((x) => parseColours(x, loose, depth + 1));
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (['r', 'g', 'b'].every((k) => typeof o[k] === 'number')) return parseColours([o.r, o.g, o.b], loose, depth + 1);
  }
  return [];
}

/** Small deterministic PRNG (mulberry32), 0 <= x < 1. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hashSeed(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}
