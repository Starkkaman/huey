// Built-in drivers. Later: wled (task 3) and user YAML/JS drivers (task 4) register on the same registry.
import { groupDriver } from './group.js';
import { haLightDriver } from './ha-light.js';
import { DriverRegistry } from './registry.js';
import { WledDriver } from './wled.js';

export { DriverRegistry } from './registry.js';
export type { Driver, DriverCommand, DriverContext, DriverLog } from './types.js';
export { groupDriver, haLightDriver };
export { WledDriver, isWledDriver, type NativeEffect, type WledHooks, type WledOptions } from './wled.js';

/** Priorities: user drivers 100, integration drivers (wled) 50, group 10, ha-light 0 (catch-all). */
export const PRIORITY = { user: 100, integration: 50, group: 10, fallback: 0 } as const;

export function builtinRegistry(): DriverRegistry {
  const reg = new DriverRegistry();
  reg.register(new WledDriver(), PRIORITY.integration);
  reg.register(groupDriver, PRIORITY.group);
  reg.register(haLightDriver, PRIORITY.fallback);
  return reg;
}
