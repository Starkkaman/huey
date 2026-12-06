/* Default scene names from the house's colours: the one or two dominant colours as plain words ("Gold + Teal",
   "Warm white", "Deep blue"). Pure (no DOM), unit-tested in web/test/scene-name.test.ts. */
import { isW, mod360, type C } from './colour';

/** Hue table: [start of the band in degrees, word]; a band runs to the next start. */
const BANDS: [number, string][] = [[0, 'Red'], [10, 'Orange'], [28, 'Gold'], [45, 'Yellow'], [70, 'Green'], [160, 'Teal'],
  [195, 'Sky blue'], [220, 'Deep blue'], [250, 'Violet'], [285, 'Purple'], [315, 'Pink'], [345, 'Red']];
/** Whites at or below this colour temperature are warm, above it cool. */
const WARM_MAX_K = 4000;
/** Saturation below this reads as a white. */
const PALE = 22;

/** One colour as a word. `kelvin` is the light's real colour temperature (whites); without it the disc kelvin is used. */
export function colourWord(c: C, kelvin?: number): string {
  if (isW(c)) return (kelvin ?? c.k) <= WARM_MAX_K ? 'Warm white' : 'Cool white';
  const h = mod360(c.h);
  if (c.s < PALE) return h < 90 || h >= 300 ? 'Warm white' : 'Cool white';
  let w = BANDS[0]![1];
  for (const [start, word] of BANDS) if (h >= start) w = word;
  return w;
}

/** A lit colour in the house: its colour, the light's real kelvin for whites, and its weight (brightness). */
export interface Lit { c: C; kelvin?: number; w: number }
/** A second colour joins the name when it has at least this share of the light. */
const SECOND_SHARE = 0.2;

export function sceneName(lit: Lit[]): string {
  const by = new Map<string, number>();
  for (const x of lit) { const k = colourWord(x.c, x.kelvin); by.set(k, (by.get(k) ?? 0) + Math.max(0.05, x.w)); }
  if (!by.size) return 'All off';
  const total = [...by.values()].reduce((a, b) => a + b, 0);
  const top = [...by].sort((a, b) => b[1] - a[1]);
  const [a, b] = top;
  return b && b[1] / total >= SECOND_SHARE ? `${a![0]} + ${b[0]}` : a![0];
}

/** The HA scene id a name becomes (same rule as the server's sceneSlug in server/src/hub.ts). */
export const slug = (name: string) =>
  name.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 50) || 'huey_scene';

/** `name`, or `name 2`, `name 3`… when a scene already has it. `taken` = existing scene names and/or ids
 *  ("scene.x" or "x"); names compare by the scene id they become, so a save never overwrites an existing scene. */
export function uniqueName(name: string, taken: string[]): string {
  const t = new Set(taken.map((s) => slug(s.replace(/^scene\./, ''))));
  if (!t.has(slug(name))) return name;
  for (let n = 2; ; n++) if (!t.has(slug(`${name} ${n}`))) return `${name} ${n}`;
}
