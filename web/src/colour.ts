// Colour maths: kelvin/hs to RGB, OKLab mixing (Björn Ottosson), names, ink contrast.
// A colour C is either a hue {h 0..360, s 0..100} or a white {k, y?}; k is on the wheel's disc scale (K0..K1),
// y (-1..1) remembers where on the disc a white was picked so its puck doesn't jump.
export type Hue = { h: number; s: number };
export type White = { k: number; y?: number };
export type C = Hue | White;
export type RGB = [number, number, number];

export const K0 = 2200, K1 = 6500;
export const isW = (c: C): c is White => 'k' in c;
export const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
export const mod360 = (h: number) => ((h % 360) + 360) % 360;
export const hueTo = (a: number, b: number, t: number) => { const d = ((b - a + 540) % 360) - 180; return mod360(a + d * t); };

export function k2rgb(k: number): RGB {
  const t = k / 100; let r: number, g: number, b: number;
  if (t <= 66) { r = 255; g = 99.4708025861 * Math.log(t) - 161.1195681661; b = t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307; }
  else { r = 329.698727446 * Math.pow(t - 60, -0.1332047592); g = 288.1221695283 * Math.pow(t - 60, -0.0755148492); b = 255; }
  return [r, g, b].map((v) => Math.round(clamp(v, 0, 255))) as RGB;
}
export function hs2rgb(h: number, s: number): RGB {
  s /= 100; const f = (n: number) => { const k = (n + h / 60) % 6; return Math.round(255 * (1 - s * Math.max(0, Math.min(k, 4 - k, 1)))); };
  return [f(5), f(3), f(1)];
}
export const rgbOf = (c: C): RGB => (isW(c) ? k2rgb(c.k) : hs2rgb(mod360(c.h), c.s));
export const css = (a: RGB, alpha = 1) => `rgb(${a[0]} ${a[1]} ${a[2]} / ${alpha})`;
export function hsOf([r, g, b]: RGB): Hue {
  const mx = Math.max(r, g, b), d = mx - Math.min(r, g, b);
  const h = !d ? 0 : mx === r ? ((g - b) / d + 6) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: Math.round(h * 60) % 360, s: Math.round(mx ? (d / mx) * 100 : 0) };
}
export const hsC = (c: C): Hue => (isW(c) ? hsOf(rgbOf(c)) : c);
export const eqC = (a: C | undefined, b: C | undefined) => JSON.stringify(a) === JSON.stringify(b);

/* OKLab: mixing two colours in it is a straight line, perceptually even, and never invents a third hue */
const lin = (v: number) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const gam = (v: number) => 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
export type Lab = [number, number, number];
export function lab([R, G, B]: RGB): Lab {
  const r = lin(R), g = lin(G), b = lin(B);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b), m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b),
    s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}
export function fromLab([L, a, b]: Lab): RGB {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s]
    .map((v) => Math.round(Math.max(0, Math.min(255, gam(Math.max(0, v)))))) as RGB;
}
export const mixOk = (a: RGB, b: RGB, t: number): RGB => { const A = lab(a), B = lab(b); return fromLab(A.map((v, i) => v + (B[i]! - v) * t) as Lab); };
/** Colour at t (0..1) along stops mixed in OKLab between neighbours (the brightness arc's gradient). */
export function colAt(cols: RGB[], t: number): RGB {
  if (cols.length === 1) return cols[0]!;
  const x = t * (cols.length - 1), i = Math.min(cols.length - 2, Math.floor(x));
  return mixOk(cols[i]!, cols[i + 1]!, x - i);
}

const HUES: [number, string][] = [[0, 'red'], [18, 'coral'], [32, 'orange'], [45, 'gold'], [58, 'yellow'], [85, 'lime'], [125, 'green'], [165, 'mint'],
  [185, 'teal'], [205, 'sky'], [228, 'blue'], [255, 'indigo'], [278, 'violet'], [300, 'purple'], [322, 'magenta'], [342, 'pink'], [360, 'red']];
export function cname(c: C, kelvin?: number): string {
  if (isW(c)) { const k = kelvin ?? c.k; return k <= 2400 ? 'candle' : k <= 3200 ? 'warm' : k <= 4800 ? 'neutral' : 'daylight'; }
  if (c.s < 22) return 'white';
  let best = HUES[0]!; for (const hh of HUES) if (Math.abs(hh[0] - c.h) < Math.abs(best[0] - c.h)) best = hh;
  return (c.s < 50 ? 'soft ' : '') + best[1];
}
// ink or paper on a colour: whichever contrasts more (WCAG relative luminance)
const rl = ([r, g, b]: RGB) => { const f = (v: number) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
const INK: RGB = [16, 20, 29], PAPER: RGB = [249, 247, 242], cr = (x: number, y: number) => (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
export const ink = (rgb: RGB) => { const L = rl(rgb); return cr(L, rl(INK)) >= cr(L, rl(PAPER)) ? 'rgb(16 20 29)' : 'rgb(249 247 242)'; };
/** CSS for a strip: N stops evenly along it; 1 stop is one flat colour. */
export const gradCss = (st: C[]) => { const c = st.map((x) => css(rgbOf(x))); return c.length === 1 ? c[0]! : `linear-gradient(90deg,${c.join(',')})`; };
