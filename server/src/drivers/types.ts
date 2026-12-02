// Driver interface: a driver claims lights, declares their capabilities and turns commands into calls.
import type { Light } from '../model.js';
import type { Hs, LightCaps } from '../protocol.js';

/** Wanted state for one light. Absent fields are left as they are. */
export interface DriverCommand {
  lightId: string;
  /** false = turn off (other fields ignored). true or absent = on with the given values. */
  on?: boolean;
  hs?: Hs;
  kelvin?: number;
  /** 0..1 */
  brightness?: number;
  stops?: Hs[];
  /** Seconds. The rate limiter fills in ~min interval when absent. */
  transition?: number;
  /** Set by the rate limiter when it filled in `transition` (the command asked for none, e.g. a direct drag): drivers
   * that fade on their own (WLED's tt) treat the change as a plain one. */
  autoTransition?: boolean;
  /** Different values per group member (member id → fields). Groups delegate these to the members' drivers. */
  perMember?: Record<string, Omit<DriverCommand, 'lightId' | 'perMember'>>;
}

export interface DriverLog {
  debug(...a: unknown[]): void;
  info(...a: unknown[]): void;
  warn(...a: unknown[]): void;
  error(...a: unknown[]): void;
}

export interface DriverContext {
  /** Internal model light (HA facts) by entity id. */
  light(id: string): Light | undefined;
  callService(domain: string, service: string, data?: Record<string, unknown>, target?: Record<string, unknown>): Promise<unknown>;
  /** The driver that owns a light (for delegation, e.g. groups → members). */
  driverFor(id: string): Driver | undefined;
  fetch: typeof fetch;
  log: DriverLog;
}

export interface Driver {
  id: string;
  /** Minimum ms between commands to one light (settings can override). */
  minIntervalMs: number;
  match(light: Light, ctx: DriverContext): boolean;
  /** Capabilities on the wire. Setting maxStops marks the light as a strip. */
  caps(light: Light, ctx: DriverContext): LightCaps;
  apply(cmd: DriverCommand, ctx: DriverContext): Promise<void>;
}
