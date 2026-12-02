// YAML ("no-code") user drivers: match rules + capabilities + templated service calls per action.
// Reference: docs/DRIVERS.md. Parsing validates the whole file and lists every problem it finds.
import { parse as parseYaml } from 'yaml';
import type { Light } from '../../model.js';
import type { LightCaps } from '../../protocol.js';
import { haCaps, haLightDriver } from '../ha-light.js';
import { MAX_STOPS } from '../../settings.js';
import type { Driver, DriverCommand, DriverContext } from '../types.js';
import { checkTemplates, render } from './template.js';
import { DriverConfigError, type UserCommand } from './types.js';
import { commandVars, KNOWN_VARIABLES } from './vars.js';

export const ACTIONS = ['set_colour', 'set_white', 'set_brightness', 'set_gradient', 'effect', 'turn_on', 'turn_off'] as const;
type ActionName = (typeof ACTIONS)[number];

type ServiceCall = { service: string; data?: Record<string, unknown>; target?: Record<string, unknown> };
type MqttCall = { mqtt: { topic: string; payload?: unknown; retain?: boolean; qos?: number } };
type Call = ServiceCall | MqttCall;

export interface YamlDriverSpec {
  id: string;
  name: string;
  match: { entities: string[]; integration: string[]; name: string[] };
  kind?: 'bulb' | 'strip' | 'onoff';
  caps: { colour?: boolean; white?: boolean; brightness?: boolean; max_stops?: number; effects?: string[] };
  min_interval_ms: number;
  actions: Partial<Record<ActionName, Call[]>>;
}

export const DEFAULT_MIN_INTERVAL = 400;
export const DEFAULT_STRIP_STOPS = MAX_STOPS;
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SERVICE_RE = /^[a-z0-9_]+\.[a-z0-9_]+$/;
const TOP_KEYS = ['id', 'name', 'match', 'kind', 'caps', 'min_interval_ms', 'actions'];
const MATCH_KEYS = ['entities', 'integration', 'name'];
const CAPS_KEYS = ['colour', 'white', 'brightness', 'max_stops', 'effects'];
const HINTS: Record<string, string> = {
  set_color: 'set_colour',
  color: 'colour',
  maxStops: 'max_stops',
  minIntervalMs: 'min_interval_ms',
  capabilities: 'caps',
  integrations: 'integration',
  entity: 'entities',
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function unknownKeys(o: Record<string, unknown>, allowed: string[], path: string, errors: string[]) {
  for (const k of Object.keys(o)) {
    if (allowed.includes(k)) continue;
    const hint = HINTS[k] ? ` (did you mean "${HINTS[k]}"?)` : '';
    errors.push(`${path ? path + '.' : ''}${k}: unknown key${hint}; allowed: ${allowed.join(', ')}`);
  }
}

function stringList(v: unknown, path: string, errors: string[]): string[] {
  if (v === undefined) return [];
  const list = Array.isArray(v) ? v : [v];
  if (!list.every((x) => typeof x === 'string' && x.length > 0)) {
    errors.push(`${path}: must be a text or a list of texts`);
    return [];
  }
  return list as string[];
}

function parseCall(v: unknown, path: string, errors: string[]): Call | null {
  if (!isObj(v)) {
    errors.push(`${path}: must be { service: domain.service, data: {...} } or { mqtt: { topic, payload } }`);
    return null;
  }
  if ('mqtt' in v) {
    unknownKeys(v, ['mqtt'], path, errors);
    const m = v.mqtt;
    if (!isObj(m)) {
      errors.push(`${path}.mqtt: must be { topic, payload, retain?, qos? }`);
      return null;
    }
    unknownKeys(m, ['topic', 'payload', 'retain', 'qos'], `${path}.mqtt`, errors);
    if (typeof m.topic !== 'string' || !m.topic) errors.push(`${path}.mqtt.topic: required text`);
    if (m.retain !== undefined && typeof m.retain !== 'boolean') errors.push(`${path}.mqtt.retain: must be true or false`);
    if (m.qos !== undefined && ![0, 1, 2].includes(m.qos as number)) errors.push(`${path}.mqtt.qos: must be 0, 1 or 2`);
    errors.push(...checkTemplates(m, KNOWN_VARIABLES, `${path}.mqtt`));
    return { mqtt: m as MqttCall['mqtt'] };
  }
  unknownKeys(v, ['service', 'data', 'target'], path, errors);
  if (typeof v.service !== 'string' || !v.service) {
    errors.push(`${path}.service: required, e.g. light.turn_on`);
    return null;
  }
  if (!v.service.includes('{{') && !SERVICE_RE.test(v.service)) errors.push(`${path}.service: must look like domain.service, got "${v.service}"`);
  if (v.data !== undefined && !isObj(v.data)) errors.push(`${path}.data: must be a mapping`);
  if (v.target !== undefined && !isObj(v.target)) errors.push(`${path}.target: must be a mapping`);
  errors.push(...checkTemplates({ service: v.service, data: v.data, target: v.target }, KNOWN_VARIABLES, path));
  const call: ServiceCall = { service: v.service };
  if (isObj(v.data)) call.data = v.data;
  if (isObj(v.target)) call.target = v.target;
  return call;
}

/** Validate a parsed YAML document. Throws DriverConfigError listing every problem. */
export function validateYamlDriver(doc: unknown): YamlDriverSpec {
  const errors: string[] = [];
  if (!isObj(doc)) throw new DriverConfigError('the file must be a YAML mapping (id:, match:, actions: …)');
  unknownKeys(doc, TOP_KEYS, '', errors);

  const id = doc.id;
  if (typeof id !== 'string' || !ID_RE.test(id)) errors.push('id: required; lowercase letters, digits, "-" or "_" (e.g. my-pixels)');
  if (doc.name !== undefined && (typeof doc.name !== 'string' || !doc.name)) errors.push('name: must be a text');

  const match: YamlDriverSpec['match'] = { entities: [], integration: [], name: [] };
  if (!isObj(doc.match)) errors.push('match: required; give entities, integration and/or name');
  else {
    unknownKeys(doc.match, MATCH_KEYS, 'match', errors);
    match.entities = stringList(doc.match.entities, 'match.entities', errors);
    match.integration = stringList(doc.match.integration, 'match.integration', errors);
    match.name = stringList(doc.match.name, 'match.name', errors);
    if (!match.entities.length && !match.integration.length && !match.name.length)
      errors.push('match: needs at least one of entities, integration, name');
  }

  let kind: YamlDriverSpec['kind'];
  if (doc.kind !== undefined) {
    if (doc.kind === 'bulb' || doc.kind === 'strip' || doc.kind === 'onoff') kind = doc.kind;
    else errors.push('kind: must be bulb, strip or onoff');
  }

  const caps: YamlDriverSpec['caps'] = {};
  if (doc.caps !== undefined) {
    if (!isObj(doc.caps)) errors.push('caps: must be a mapping');
    else {
      unknownKeys(doc.caps, CAPS_KEYS, 'caps', errors);
      for (const k of ['colour', 'white', 'brightness'] as const) {
        const v = doc.caps[k];
        if (v === undefined) continue;
        if (typeof v !== 'boolean') errors.push(`caps.${k}: must be true or false`);
        else caps[k] = v;
      }
      const ms = doc.caps.max_stops;
      if (ms !== undefined) {
        // 4–5 (allowed before 0.1.6) still load and count as MAX_STOPS (3).
        if (typeof ms !== 'number' || !Number.isInteger(ms) || ms < 1 || ms > 5) errors.push('caps.max_stops: must be a whole number 1..3');
        else caps.max_stops = ms;
      }
      if (doc.caps.effects !== undefined) caps.effects = stringList(doc.caps.effects, 'caps.effects', errors);
    }
  }
  if (caps.max_stops !== undefined && kind !== undefined && kind !== 'strip') errors.push('caps.max_stops: only for kind: strip');

  let minInterval = DEFAULT_MIN_INTERVAL;
  if (doc.min_interval_ms !== undefined) {
    const v = doc.min_interval_ms;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 50 || v > 10000) errors.push('min_interval_ms: must be a number 50..10000');
    else minInterval = Math.round(v);
  }

  const actions: YamlDriverSpec['actions'] = {};
  if (!isObj(doc.actions) || Object.keys(doc.actions).length === 0) errors.push(`actions: required; any of ${ACTIONS.join(', ')}`);
  else {
    unknownKeys(doc.actions, [...ACTIONS], 'actions', errors);
    for (const name of ACTIONS) {
      const a = doc.actions[name];
      if (a === undefined) continue;
      const list = Array.isArray(a) ? a : [a];
      if (!list.length) errors.push(`actions.${name}: empty list`);
      const calls = list.map((c, i) => parseCall(c, Array.isArray(a) ? `actions.${name}[${i}]` : `actions.${name}`, errors));
      if (calls.every((c): c is Call => c !== null)) actions[name] = calls;
    }
  }

  const isStrip = kind === 'strip' || (kind === undefined && caps.max_stops !== undefined);
  if (isStrip && isObj(doc.actions) && !('set_gradient' in doc.actions)) errors.push('actions.set_gradient: required for a strip (kind: strip or caps.max_stops)');
  if (caps.effects?.length && isObj(doc.actions) && !('effect' in doc.actions)) errors.push('actions.effect: required when caps.effects lists effects');

  if (errors.length) throw new DriverConfigError(errors.join('; '));
  return {
    id: id as string,
    name: (doc.name as string | undefined) ?? (id as string),
    match,
    ...(isStrip ? { kind: 'strip' as const } : kind ? { kind } : {}),
    caps,
    min_interval_ms: minInterval,
    actions,
  };
}

/** Parse YAML text into a validated spec. YAML syntax errors carry line and column. */
export function parseYamlDriver(text: string): YamlDriverSpec {
  let doc: unknown;
  try {
    doc = parseYaml(text, { prettyErrors: true });
  } catch (err) {
    throw new DriverConfigError(`YAML syntax: ${(err as Error).message.split('\n')[0]}`);
  }
  return validateYamlDriver(doc);
}

/** Case-insensitive glob (* and ?) → RegExp for the whole text. */
export function globToRegExp(glob: string): RegExp {
  const body = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${body}$`, 'i');
}

export function yamlMatcher(spec: YamlDriverSpec['match']): (light: Light) => boolean {
  const entities = spec.entities.map(globToRegExp);
  const names = spec.name.map(globToRegExp);
  const platforms = new Set(spec.integration.map((x) => x.toLowerCase()));
  return (light) =>
    entities.some((re) => re.test(light.id)) || platforms.has(light.platform.toLowerCase()) || names.some((re) => re.test(light.name));
}

export function yamlCaps(spec: YamlDriverSpec, light: Light): LightCaps {
  if (spec.kind === 'onoff') return { colour: false, white: false, brightness: false };
  const base = haCaps(light);
  const caps: LightCaps = {
    colour: spec.caps.colour ?? base.colour,
    white: spec.caps.white ?? base.white,
    brightness: spec.caps.brightness ?? base.brightness,
  };
  if (spec.kind === 'strip') caps.maxStops = Math.min(MAX_STOPS, spec.caps.max_stops ?? DEFAULT_STRIP_STOPS);
  if (spec.caps.effects?.length) caps.effects = [...spec.caps.effects];
  return caps;
}

/** The action a command runs (null = not defined: fall back to the built-in light.* behaviour). */
export function pickAction(spec: YamlDriverSpec, cmd: UserCommand): { name: ActionName; calls: Call[] | undefined } {
  const a = spec.actions;
  if (cmd.on === false) return { name: 'turn_off', calls: a.turn_off };
  if (cmd.effect !== undefined) return { name: 'effect', calls: a.effect };
  if (cmd.stops?.length && a.set_gradient) return { name: 'set_gradient', calls: a.set_gradient };
  if (cmd.hs) return { name: 'set_colour', calls: a.set_colour };
  if (cmd.kelvin !== undefined) return { name: 'set_white', calls: a.set_white };
  if (cmd.brightness !== undefined) return { name: 'set_brightness', calls: a.set_brightness };
  return { name: 'turn_on', calls: a.turn_on };
}

/** Rendered HA service calls for one command ([] when the action falls back to the built-in behaviour). */
export function renderCalls(
  spec: YamlDriverSpec,
  cmd: UserCommand,
): { action: ActionName; fallback: boolean; calls: { domain: string; service: string; data: Record<string, unknown>; target?: Record<string, unknown> }[] } {
  const { name, calls } = pickAction(spec, cmd);
  if (!calls) {
    if (name === 'effect') throw new Error(`driver ${spec.id} has no effect action`);
    return { action: name, fallback: true, calls: [] };
  }
  const vars = commandVars(cmd);
  const out = calls.map((call) => {
    if ('mqtt' in call) {
      const m = (render(call.mqtt, vars) ?? {}) as Record<string, unknown>;
      const payload = m.payload === undefined ? '' : typeof m.payload === 'string' ? m.payload : JSON.stringify(m.payload);
      const data: Record<string, unknown> = { topic: m.topic, payload };
      if (m.retain !== undefined) data.retain = m.retain;
      if (m.qos !== undefined) data.qos = m.qos;
      return { domain: 'mqtt', service: 'publish', data };
    }
    const full = String(render(call.service, vars) ?? '');
    if (!SERVICE_RE.test(full)) throw new Error(`action ${name}: service "${full}" is not domain.service`);
    const [domain, service] = full.split('.') as [string, string];
    const data = (call.data ? render(call.data, vars) : {}) as Record<string, unknown>;
    const target = call.target ? (render(call.target, vars) as Record<string, unknown>) : undefined;
    return { domain, service, data, ...(target ? { target } : {}) };
  });
  return { action: name, fallback: false, calls: out };
}

/** A Driver from a validated spec. */
export function yamlDriver(spec: YamlDriverSpec): Driver & { name: string } {
  const matches = yamlMatcher(spec.match);
  return {
    id: spec.id,
    name: spec.name,
    minIntervalMs: spec.min_interval_ms,
    match: (light) => matches(light),
    caps: (light) => yamlCaps(spec, light),
    async apply(cmd: DriverCommand, ctx: DriverContext) {
      const r = renderCalls(spec, cmd as UserCommand);
      if (r.fallback) {
        await haLightDriver.apply(cmd, ctx);
        return;
      }
      for (const c of r.calls) await ctx.callService(c.domain, c.service, c.data, c.target);
    },
  };
}
