// Types shared by the user driver loader, the YAML driver and the JS driver (docs/DRIVERS.md).
import type { HaState } from '../../ha-types.js';
import type { Light } from '../../model.js';
import type { Settings } from '../../protocol.js';
import type { DriverCommand, DriverContext, DriverLog } from '../types.js';

/** A command as user drivers see it: the driver command plus an optional native effect. */
export type UserCommand = DriverCommand & {
  /** Native effect name (one of caps.effects). */
  effect?: string;
  speed?: number;
  intensity?: number;
};

/** What a JS driver's functions get as `ctx`. */
export interface JsDriverContext {
  callService: DriverContext['callService'];
  fetch: typeof fetch;
  /** Logger; lines are prefixed with the driver id. */
  log: DriverLog;
  /** Huey's settings (a read-only copy). */
  readonly settings: Settings;
  /** Current HA state of any entity (a copy), or undefined. */
  state(entityId: string): HaState | undefined;
  /** Huey's model of a light (HA facts) by entity id. */
  light(entityId: string): Light | undefined;
}

/** Extra context the loader needs beyond DriverContext. */
export interface UserDriverHost {
  settings(): Settings;
  state(entityId: string): HaState | undefined;
}

export class DriverConfigError extends Error {}
