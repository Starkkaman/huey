// Small colour helpers (wire units: hue 0..360, saturation 0..1).

const hex2 = (x: number) => Math.round(Math.min(255, Math.max(0, x))).toString(16).padStart(2, '0');

export function rgbToHex([r, g, b]: [number, number, number]): string {
  return `#${hex2(r)}${hex2(g)}${hex2(b)}`;
}

/** HSV with value 1 → #rrggbb. */
export function hsToHex(h: number, s: number): string {
  const f = (n: number) => {
    const k = (n + h / 60) % 6;
    return 255 * (1 - s * Math.max(0, Math.min(k, 4 - k, 1)));
  };
  return rgbToHex([f(5), f(3), f(1)]);
}

/** Approximate colour of a black body at `kelvin` (Tanner Helland's fit) → #rrggbb. */
export function kelvinToHex(kelvin: number): string {
  const t = Math.min(40000, Math.max(1000, kelvin)) / 100;
  const r = t <= 66 ? 255 : 329.698727446 * (t - 60) ** -0.1332047592;
  const g = t <= 66 ? 99.4708025861 * Math.log(t) - 161.1195681661 : 288.1221695283 * (t - 60) ** -0.0755148492;
  const b = t >= 66 ? 255 : t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307;
  return rgbToHex([r, g, b]);
}
