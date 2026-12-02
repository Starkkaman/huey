// Default driver: any light.* through light.turn_on / light.turn_off.
import { FEATURE_TRANSITION, type Light } from '../model.js';
import type { LightCaps } from '../protocol.js';
import type { Driver, DriverCommand, DriverContext } from './types.js';

export function haCaps(light: Light): LightCaps {
  return { colour: light.capabilities.color, white: light.capabilities.colorTemp, brightness: light.capabilities.brightness };
}

const round = (x: number, digits: number) => Math.round(x * 10 ** digits) / 10 ** digits;

/** light.turn_on / turn_off service data for a command. Values a light can't take are dropped. */
export function haServiceCall(light: Light | undefined, cmd: DriverCommand): { service: 'turn_on' | 'turn_off'; data: Record<string, unknown> } {
  const caps = light?.capabilities ?? { color: true, colorTemp: true, brightness: true };
  const data: Record<string, unknown> = {};
  const transitionOk = !light || (light.supportedFeatures & FEATURE_TRANSITION) !== 0;
  if (cmd.transition !== undefined && transitionOk) data.transition = round(Math.max(0, cmd.transition), 2);
  if (cmd.on === false) return { service: 'turn_off', data };
  if (cmd.hs && caps.color) {
    data.hs_color = [round(cmd.hs[0], 1), round(cmd.hs[1] * 100, 1)];
  } else if (cmd.kelvin !== undefined && caps.colorTemp) {
    let k = cmd.kelvin;
    if (caps.minKelvin !== undefined) k = Math.max(caps.minKelvin, k);
    if (caps.maxKelvin !== undefined) k = Math.min(caps.maxKelvin, k);
    data.color_temp_kelvin = Math.round(k);
  }
  if (cmd.brightness !== undefined && caps.brightness) {
    data.brightness_pct = Math.round(Math.min(1, Math.max(0, cmd.brightness)) * 100);
  }
  return { service: 'turn_on', data };
}

export const haLightDriver: Driver = {
  id: 'ha-light',
  minIntervalMs: 400,
  match: (light) => light.id.startsWith('light.'),
  caps: (light) => haCaps(light),
  async apply(cmd: DriverCommand, ctx: DriverContext) {
    const { service, data } = haServiceCall(ctx.light(cmd.lightId), cmd);
    await ctx.callService('light', service, data, { entity_id: cmd.lightId });
  },
};
