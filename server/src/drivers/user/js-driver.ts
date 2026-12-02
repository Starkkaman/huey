// JS user drivers: an .mjs file whose default export is { id, name?, match, caps?, apply, minIntervalMs? }.
// They run inside the Huey process with the add-on's permissions (docs/DRIVERS.md). Every call is guarded:
// match/caps errors are caught, apply gets a timeout.
import { pathToFileURL } from 'node:url';
import type { Light } from '../../model.js';
import type { LightCaps } from '../../protocol.js';
import { MAX_STOPS } from '../../settings.js';
import { haCaps } from '../ha-light.js';
import type { Driver, DriverCommand, DriverContext, DriverLog } from '../types.js';
import { DriverConfigError, type JsDriverContext, type UserCommand, type UserDriverHost } from './types.js';
import { DEFAULT_MIN_INTERVAL } from './yaml-driver.js';

export const JS_TIMEOUT_MS = 5000;
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface JsDriverModule {
  id: string;
  name?: string;
  minIntervalMs?: number;
  match(light: Light, ctx: JsDriverContext): boolean;
  caps?(light: Light, ctx: JsDriverContext): LightCaps;
  apply(cmd: UserCommand, ctx: JsDriverContext): Promise<void> | void;
}

const isThenable = (v: unknown): v is PromiseLike<unknown> => typeof (v as { then?: unknown } | null)?.then === 'function';

/** Import an .mjs file fresh (the query string busts Node's module cache on reload). */
export async function importJsDriver(file: string, version: number): Promise<JsDriverModule> {
  const url = `${pathToFileURL(file).href}?v=${version}`;
  const mod = (await import(url)) as { default?: unknown };
  return validateJsModule(mod.default);
}

export function validateJsModule(m: unknown): JsDriverModule {
  const errors: string[] = [];
  if (!m || typeof m !== 'object') throw new DriverConfigError('needs `export default { id, match, apply }`');
  const d = m as Record<string, unknown>;
  if (typeof d.id !== 'string' || !ID_RE.test(d.id)) errors.push('id: required; lowercase letters, digits, "-" or "_"');
  if (d.name !== undefined && typeof d.name !== 'string') errors.push('name: must be a string');
  if (typeof d.match !== 'function') errors.push('match(light, ctx): required function');
  if (d.caps !== undefined && typeof d.caps !== 'function') errors.push('caps(light, ctx): must be a function');
  if (typeof d.apply !== 'function') errors.push('apply(cmd, ctx): required function');
  const mi = d.minIntervalMs;
  if (mi !== undefined && (typeof mi !== 'number' || !Number.isFinite(mi) || mi < 50 || mi > 10000)) errors.push('minIntervalMs: must be a number 50..10000');
  if (errors.length) throw new DriverConfigError(errors.join('; '));
  return d as unknown as JsDriverModule;
}

/** Keep only well-formed capability fields from a JS driver's caps() result. */
export function sanitizeCaps(v: unknown): LightCaps {
  if (!v || typeof v !== 'object') throw new Error('caps() must return { colour, white, brightness, maxStops?, effects? }');
  const c = v as Record<string, unknown>;
  const caps: LightCaps = { colour: c.colour === true, white: c.white === true, brightness: c.brightness === true };
  if (typeof c.maxStops === 'number' && c.maxStops >= 1) caps.maxStops = Math.min(MAX_STOPS, Math.floor(c.maxStops));
  if (Array.isArray(c.effects)) caps.effects = c.effects.filter((x): x is string => typeof x === 'string');
  if (Array.isArray(c.palettes)) caps.palettes = c.palettes.filter((x): x is string => typeof x === 'string');
  return caps;
}

export function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000} s`)), ms);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

function prefixed(log: DriverLog, id: string): DriverLog {
  return {
    debug: (...a) => log.debug(`[${id}]`, ...a),
    info: (...a) => log.info(`[${id}]`, ...a),
    warn: (...a) => log.warn(`[${id}]`, ...a),
    error: (...a) => log.error(`[${id}]`, ...a),
  };
}

export function jsContext(id: string, ctx: DriverContext, host: UserDriverHost): JsDriverContext {
  return {
    callService: (domain, service, data, target) => ctx.callService(domain, service, data, target),
    fetch: ctx.fetch,
    log: prefixed(ctx.log, id),
    get settings() {
      return structuredClone(host.settings());
    },
    state: (entityId) => {
      const s = host.state(entityId);
      return s ? structuredClone(s) : undefined;
    },
    light: (entityId) => {
      const l = ctx.light(entityId);
      return l ? structuredClone(l) : undefined;
    },
  };
}

/** A Driver around a JS module. match/caps must be synchronous; apply is limited to `timeoutMs`. */
export function jsDriver(mod: JsDriverModule, host: UserDriverHost, timeoutMs = JS_TIMEOUT_MS): Driver & { name: string } {
  const id = mod.id;
  return {
    id,
    name: mod.name ?? id,
    minIntervalMs: mod.minIntervalMs ?? DEFAULT_MIN_INTERVAL,
    match(light, ctx) {
      const r = mod.match(structuredClone(light), jsContext(id, ctx, host));
      if (isThenable(r)) throw new Error('match() must return true or false (not a Promise)');
      return r === true;
    },
    caps(light, ctx) {
      if (!mod.caps) return haCaps(light);
      const r = mod.caps(structuredClone(light), jsContext(id, ctx, host));
      if (isThenable(r)) throw new Error('caps() must return an object (not a Promise)');
      return sanitizeCaps(r);
    },
    async apply(cmd: DriverCommand, ctx: DriverContext) {
      const run = async () => mod.apply(structuredClone(cmd) as UserCommand, jsContext(id, ctx, host));
      await withTimeout(run(), timeoutMs, 'apply()');
    },
  };
}
