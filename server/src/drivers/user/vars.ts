// Template variables for YAML driver actions, built from one command (docs/DRIVERS.md "Variables").
import { rgbToHex } from '../../colour.js';
import type { Hs } from '../../protocol.js';
import type { UserCommand } from './types.js';

export const VARIABLES = [
  'entity_id',
  'object_id',
  'h',
  's',
  's100',
  'b',
  'b100',
  'b255',
  'rgb',
  'hex',
  'kelvin',
  'transition',
  'stops',
  'stops_rgb',
  'stops_rgb_json',
  'stops_hex',
  'effect',
  'speed',
  'intensity',
] as const;

export const KNOWN_VARIABLES: ReadonlySet<string> = new Set(VARIABLES);

const round = (x: number, digits: number) => Math.round(x * 10 ** digits) / 10 ** digits;
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

/** HSV with value 1 → [r, g, b] 0..255 integers. */
export function hsToRgb(h: number, s: number): [number, number, number] {
  const f = (n: number) => {
    const k = (n + h / 60) % 6;
    return Math.round(255 * (1 - s * Math.max(0, Math.min(k, 4 - k, 1))));
  };
  return [f(5), f(3), f(1)];
}

/** Variables for a command. Values the command doesn't carry are undefined (left out of the call). */
export function commandVars(cmd: UserCommand): Record<string, unknown> {
  const entityId = cmd.lightId;
  const v: Record<string, unknown> = {
    entity_id: entityId,
    object_id: entityId.includes('.') ? entityId.slice(entityId.indexOf('.') + 1) : entityId,
  };
  if (cmd.hs) {
    const h = ((cmd.hs[0] % 360) + 360) % 360;
    const s = clamp01(cmd.hs[1]);
    const rgb = hsToRgb(h, s);
    Object.assign(v, { h: round(h, 1), s: round(s, 3), s100: round(s * 100, 1), rgb, hex: rgbToHex(rgb) });
  }
  if (cmd.brightness !== undefined) {
    const b = clamp01(cmd.brightness);
    Object.assign(v, { b: round(b, 3), b100: Math.round(b * 100), b255: Math.round(b * 255) });
  }
  if (cmd.kelvin !== undefined) v.kelvin = Math.round(cmd.kelvin);
  if (cmd.transition !== undefined) v.transition = round(Math.max(0, cmd.transition), 2);
  if (cmd.stops?.length) {
    const stops = cmd.stops.map(([h, s]: Hs) => ({ h: round(((h % 360) + 360) % 360, 1), s: round(clamp01(s), 3) }));
    const rgbs = stops.map((x) => hsToRgb(x.h, x.s));
    Object.assign(v, { stops, stops_rgb: rgbs, stops_rgb_json: JSON.stringify(rgbs), stops_hex: rgbs.map(rgbToHex) });
  }
  if (cmd.effect !== undefined) v.effect = cmd.effect;
  if (cmd.speed !== undefined) v.speed = cmd.speed;
  if (cmd.intensity !== undefined) v.intensity = cmd.intensity;
  return v;
}
