// User drivers: YAML parsing/validation, templating, actions → service calls, JS drivers, loading and reload.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildDemoHouse } from '../../test/fake-ha/src/fixture.js';
import { builtinRegistry, type DriverContext } from '../src/drivers/index.js';
import { UserDrivers } from '../src/drivers/user/index.js';
import { checkTemplates, render } from '../src/drivers/user/template.js';
import type { UserCommand } from '../src/drivers/user/types.js';
import { KNOWN_VARIABLES } from '../src/drivers/user/vars.js';
import { parseYamlDriver, renderCalls, yamlDriver } from '../src/drivers/user/yaml-driver.js';
import { log } from '../src/log.js';
import { buildModel } from '../src/model.js';
import { defaultSettings } from '../src/settings.js';

const house = buildDemoHouse({ pixels: true });
const model = buildModel(house, house.states);
const byId = new Map(model.lights.map((l) => [l.id, l]));
const states = new Map(house.states.map((s) => [s.entity_id, s]));
const PIXELS = 'light.demo_pixels';
const TMP_ROOT = fileURLToPath(new URL('../../.dev-data/test-tmp/', import.meta.url));

type Call = { domain: string; service: string; data: Record<string, unknown>; target: Record<string, unknown> | undefined };

function context(reg = builtinRegistry()) {
  const calls: Call[] = [];
  const ctx: DriverContext = {
    light: (id) => byId.get(id),
    callService: async (domain, service, data = {}, target) => {
      calls.push({ domain, service, data, target });
    },
    driverFor: (id) => reg.resolve(byId.get(id)!, ctx),
    fetch,
    log,
  };
  return { ctx, calls, reg };
}

const SPEC = `
id: esphome-pixels
name: ESPHome pixel strip
match:
  entities: [light.demo_pixels]
  integration: esphome
  name: "*pixel*"
kind: strip
caps: { colour: true, white: false, brightness: true, max_stops: 5, effects: [Rainbow, Twinkle] }
min_interval_ms: 150
actions:
  set_colour:     { service: light.turn_on, data: { entity_id: "{{ entity_id }}", hs_color: ["{{ h }}", "{{ s100 }}"], brightness_pct: "{{ b100 }}", transition: "{{ transition }}" } }
  set_white:      { service: light.turn_on, data: { entity_id: "{{ entity_id }}", color_temp_kelvin: "{{ kelvin }}" } }
  set_gradient:   { service: esphome.demo_pixels_set_gradient, data: { colors: "{{ stops_rgb }}", json: "{{ stops_rgb_json }}", hex: "{{ stops_hex }}" } }
  effect:         { service: light.turn_on, data: { entity_id: "{{ entity_id }}", effect: "{{ effect }}", speed: "{{ speed }}" } }
  turn_off:       { service: light.turn_off, data: { entity_id: "{{ entity_id }}" } }
`;

const MQTT_SPEC = `
id: mqtt-pixels
match: { entities: [light.demo_pixels] }
actions:
  set_colour:
    mqtt:
      topic: "pixels/{{ object_id }}/set"
      payload: { state: "ON", rgb: "{{ rgb }}", brightness: "{{ b255 }}", transition: "{{ transition }}" }
      retain: false
  turn_off: { mqtt: { topic: "pixels/{{ object_id }}/set", payload: "OFF" } }
`;

describe('YAML driver: parsing and validation', () => {
  it('parses the reference example', () => {
    const spec = parseYamlDriver(SPEC);
    expect(spec).toMatchObject({ id: 'esphome-pixels', name: 'ESPHome pixel strip', kind: 'strip', min_interval_ms: 150 });
    expect(spec.match).toEqual({ entities: ['light.demo_pixels'], integration: ['esphome'], name: ['*pixel*'] });
    expect(Object.keys(spec.actions).sort()).toEqual(['effect', 'set_colour', 'set_gradient', 'set_white', 'turn_off']);
  });

  const bad: [string, string, RegExp][] = [
    ['YAML syntax', 'id: [unclosed', /YAML syntax.*line 1/],
    ['not a mapping', '- a\n- b', /must be a YAML mapping/],
    ['missing id', 'match: { name: x }\nactions: { turn_on: { service: light.turn_on } }', /^id: required/],
    ['bad id', 'id: My Pixels\nmatch: { name: x }\nactions: { turn_on: { service: light.turn_on } }', /id: required; lowercase/],
    ['empty match', 'id: a\nmatch: {}\nactions: { turn_on: { service: light.turn_on } }', /match: needs at least one of entities, integration, name/],
    ['unknown key with hint', 'id: a\nmatch: { name: x }\ncapabilities: {}\nactions: { turn_on: { service: light.turn_on } }', /capabilities: unknown key \(did you mean "caps"\?\)/],
    ['set_color typo', 'id: a\nmatch: { name: x }\nactions: { set_color: { service: light.turn_on } }', /actions\.set_color: unknown key \(did you mean "set_colour"\?\)/],
    ['bad kind', 'id: a\nkind: lamp\nmatch: { name: x }\nactions: { turn_on: { service: light.turn_on } }', /kind: must be bulb, strip or onoff/],
    ['max_stops range', 'id: a\nmatch: { name: x }\ncaps: { max_stops: 9 }\nactions: { set_gradient: { service: light.turn_on } }', /caps\.max_stops: must be a whole number 1\.\.3/],
    ['strip needs gradient', 'id: a\nkind: strip\nmatch: { name: x }\nactions: { turn_on: { service: light.turn_on } }', /actions\.set_gradient: required for a strip/],
    ['effects need action', 'id: a\nmatch: { name: x }\ncaps: { effects: [A] }\nactions: { turn_on: { service: light.turn_on } }', /actions\.effect: required/],
    ['bad service', 'id: a\nmatch: { name: x }\nactions: { turn_on: { service: turn_on } }', /actions\.turn_on\.service: must look like domain\.service/],
    ['mqtt topic', 'id: a\nmatch: { name: x }\nactions: { turn_on: { mqtt: { payload: x } } }', /actions\.turn_on\.mqtt\.topic: required/],
    ['unknown variable', 'id: a\nmatch: { name: x }\nactions: { turn_on: { service: light.turn_on, data: { x: "{{ hue }}" } } }', /actions\.turn_on\.data\.x: unknown variable "hue"/],
    ['expression', 'id: a\nmatch: { name: x }\nactions: { turn_on: { service: light.turn_on, data: { x: "{{ h * 2 }}" } } }', /only plain variable names/],
    ['interval', 'id: a\nmatch: { name: x }\nmin_interval_ms: 5\nactions: { turn_on: { service: light.turn_on } }', /min_interval_ms: must be a number 50\.\.10000/],
  ];
  for (const [what, text, re] of bad) {
    it(`rejects: ${what}`, () => {
      expect(() => parseYamlDriver(text)).toThrow(re);
    });
  }

  it('lists every problem at once', () => {
    expect(() => parseYamlDriver('kind: lamp\nactions: {}')).toThrow(/id: required.*match: required.*kind: must be.*actions: required/);
  });
});

describe('templating', () => {
  const vars = { h: 120.5, s100: 80, rgb: [1, 2, 3], entity_id: 'light.x', none: undefined };

  it('keeps the type of a value that is exactly one variable', () => {
    expect(render({ a: '{{ h }}', b: '  {{rgb}} ', c: '{{ entity_id }}' }, vars)).toEqual({ a: 120.5, b: [1, 2, 3], c: 'light.x' });
  });

  it('makes text of anything else', () => {
    expect(render({ a: 'h={{ h }}', b: '{{ h }},{{ s100 }}', c: 'rgb {{ rgb }}', d: 'plain', e: 5 }, vars)).toEqual({
      a: 'h=120.5',
      b: '120.5,80',
      c: 'rgb [1,2,3]',
      d: 'plain',
      e: 5,
    });
  });

  it('leaves out missing values (null inside lists, empty inside text)', () => {
    expect(render({ a: '{{ none }}', b: ['{{ h }}', '{{ none }}'], c: 'x{{ none }}y' }, vars)).toEqual({ b: [120.5, null], c: 'xy' });
    expect(render('{{ none }}', vars)).toBeUndefined();
  });

  it('never reaches outside the variables', () => {
    expect(render({ a: '{{ constructor }}', b: 'x{{ __proto__ }}' }, vars)).toEqual({ b: 'x' });
    expect(checkTemplates({ a: '{{ process.env }}', b: '{{ constructor }}' }, KNOWN_VARIABLES, 'data')).toEqual([
      'data.a: only plain variable names are allowed inside {{ }}, got "{{ process.env }}"',
      'data.b: unknown variable "constructor"',
    ]);
  });
});

describe('YAML driver: actions → service calls', () => {
  const spec = parseYamlDriver(SPEC);
  const calls = (cmd: Omit<UserCommand, 'lightId'>) => renderCalls(spec, { lightId: PIXELS, ...cmd }).calls;

  it('set colour', () => {
    expect(calls({ hs: [200.04, 0.5], brightness: 0.42, transition: 0.4 })).toEqual([
      { domain: 'light', service: 'turn_on', data: { entity_id: PIXELS, hs_color: [200, 50], brightness_pct: 42, transition: 0.4 } },
    ]);
    // Values the command doesn't carry are left out.
    expect(calls({ hs: [10, 1] })[0]!.data).toEqual({ entity_id: PIXELS, hs_color: [10, 100] });
  });

  it('set white', () => {
    expect(calls({ kelvin: 2700.4 })).toEqual([{ domain: 'light', service: 'turn_on', data: { entity_id: PIXELS, color_temp_kelvin: 2700 } }]);
  });

  it('set gradient with stops_rgb, stops_rgb_json and stops_hex', () => {
    expect(calls({ stops: [[0, 1], [120, 1], [240, 0.5]], hs: [0, 1] })).toEqual([
      {
        domain: 'esphome',
        service: 'demo_pixels_set_gradient',
        data: {
          colors: [[255, 0, 0], [0, 255, 0], [128, 128, 255]],
          json: '[[255,0,0],[0,255,0],[128,128,255]]',
          hex: ['#ff0000', '#00ff00', '#8080ff'],
        },
      },
    ]);
  });

  it('effect', () => {
    expect(calls({ effect: 'Rainbow', speed: 128 })).toEqual([
      { domain: 'light', service: 'turn_on', data: { entity_id: PIXELS, effect: 'Rainbow', speed: 128 } },
    ]);
  });

  it('turn off', () => {
    expect(calls({ on: false, hs: [1, 1] })).toEqual([{ domain: 'light', service: 'turn_off', data: { entity_id: PIXELS } }]);
  });

  it('MQTT action → mqtt.publish with a JSON payload', () => {
    const mqtt = parseYamlDriver(MQTT_SPEC);
    expect(renderCalls(mqtt, { lightId: PIXELS, hs: [120, 1], brightness: 0.5 }).calls).toEqual([
      { domain: 'mqtt', service: 'publish', data: { topic: 'pixels/demo_pixels/set', payload: '{"state":"ON","rgb":[0,255,0],"brightness":128}', retain: false } },
    ]);
    expect(renderCalls(mqtt, { lightId: PIXELS, on: false }).calls[0]!.data).toEqual({ topic: 'pixels/demo_pixels/set', payload: 'OFF' });
  });

  it('falls back to light.turn_on for actions it does not define', async () => {
    const { ctx, calls: sent } = context();
    const d = yamlDriver(spec);
    await d.apply({ lightId: PIXELS, brightness: 1 }, ctx);
    expect(sent).toEqual([{ domain: 'light', service: 'turn_on', data: { brightness_pct: 100 }, target: { entity_id: PIXELS } }]);
    await expect(yamlDriver(parseYamlDriver(MQTT_SPEC)).apply({ lightId: PIXELS, effect: 'X' } as UserCommand, ctx)).rejects.toThrow(/no effect action/);
  });

  it('declares caps and kind', () => {
    const { ctx } = context();
    expect(yamlDriver(spec).caps(byId.get(PIXELS)!, ctx)).toEqual({ colour: true, white: false, brightness: true, maxStops: 3, effects: ['Rainbow', 'Twinkle'] });
    // Without caps: the light's HA capabilities.
    expect(yamlDriver(parseYamlDriver(MQTT_SPEC)).caps(byId.get(PIXELS)!, ctx)).toEqual({ colour: true, white: false, brightness: true });
  });
});

describe('user driver loading', () => {
  let dir: string;
  let toasts: string[];
  const reg = builtinRegistry();
  const { ctx } = context(reg);
  const make = (timeoutMs?: number) =>
    new UserDrivers({
      dir,
      registry: reg,
      host: { settings: () => defaultSettings(), state: (id) => states.get(id) },
      lightsFor: (id) => model.lights.filter((l) => reg.resolve(l, ctx)?.id === id).map((l) => l.id),
      onToast: (t) => toasts.push(t),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
  const owner = (id: string) => reg.resolve(byId.get(id)!, ctx)?.id;

  beforeEach(async () => {
    // Inside the repo (git-ignored .dev-data/): vitest's module runner only imports .mjs files under its root.
    await mkdir(TMP_ROOT, { recursive: true });
    dir = await mkdtemp(path.join(TMP_ROOT, 'drivers-'));
    toasts = [];
  });
  afterEach(async () => {
    for (const d of reg.list()) if (!['group', 'ha-light'].includes(d.id)) reg.unregister(d.id);
    await rm(dir, { recursive: true, force: true });
  });

  it('matches user drivers before built-ins, in filename order', async () => {
    await writeFile(path.join(dir, '20-by-entity.yaml'), 'id: by-entity\nmatch: { entities: [light.demo_pixels, "light.living_room_*"] }\nactions: { turn_on: { service: light.turn_on } }');
    await writeFile(path.join(dir, '10-by-integration.yml'), 'id: by-integration\nmatch: { integration: ESPHome }\nactions: { turn_on: { service: light.turn_on } }');
    await writeFile(path.join(dir, 'notes.txt'), 'ignored');
    const status = await make().load();
    expect(status.map((s) => [s.file, s.id, s.ok])).toEqual([
      ['10-by-integration.yml', 'by-integration', true],
      ['20-by-entity.yaml', 'by-entity', true],
    ]);
    expect(owner(PIXELS)).toBe('by-integration');
    // A user driver wins over the built-in group driver too.
    expect(owner('light.living_room_lamps')).toBe('by-entity');
    expect(owner('light.studio_desk')).toBe('ha-light');
    expect(status[0]!.lights).toEqual([PIXELS]);
  });

  it('matches friendly names with a case-insensitive glob', async () => {
    await writeFile(path.join(dir, 'a.yaml'), 'id: by-name\nmatch: { name: "demo pix*" }\nactions: { turn_on: { service: light.turn_on } }');
    await make().load();
    expect(owner(PIXELS)).toBe('by-name');
    expect(owner('light.studio_desk')).toBe('ha-light');
  });

  it('isolates broken files: errors become toasts and status entries', async () => {
    await writeFile(path.join(dir, 'a-bad.yaml'), 'id: bad\nmatch: { name: x }\nactions: { set_color: { service: light.turn_on } }');
    await writeFile(path.join(dir, 'b-throws.mjs'), 'throw new Error("boom at load");\nexport default {};');
    await writeFile(path.join(dir, 'c-syntax.mjs'), 'export default { id: "x", match( };');
    await writeFile(path.join(dir, 'd-dup.yaml'), 'id: good\nmatch: { name: nothing }\nactions: { turn_on: { service: light.turn_on } }');
    await writeFile(path.join(dir, 'e-good.yaml'), 'id: good\nmatch: { entities: [light.demo_pixels] }\nactions: { turn_on: { service: light.turn_on } }');
    await writeFile(path.join(dir, 'f-builtin.yaml'), 'id: ha-light\nmatch: { name: x }\nactions: { turn_on: { service: light.turn_on } }');
    await writeFile(path.join(dir, 'g-match-throws.mjs'), 'export default { id: "thrower", match() { throw new Error("nope"); }, async apply() {} };');
    await writeFile(path.join(dir, 'h-ok.mjs'), 'export default { id: "js-ok", match: (l) => l.id === "light.studio_desk", async apply() {} };');
    const status = await make().load();
    const byFile = Object.fromEntries(status.map((s) => [s.file, s]));
    expect(byFile['a-bad.yaml']).toMatchObject({ id: 'a-bad', ok: false, error: expect.stringMatching(/set_colour/) });
    expect(byFile['b-throws.mjs']).toMatchObject({ ok: false, error: 'boom at load' });
    expect(byFile['c-syntax.mjs']).toMatchObject({ ok: false, error: expect.any(String) });
    expect(byFile['d-dup.yaml']).toMatchObject({ ok: true });
    expect(byFile['e-good.yaml']).toMatchObject({ id: 'good', ok: false, error: 'id "good" is already used by d-dup.yaml' });
    expect(byFile['f-builtin.yaml']).toMatchObject({ ok: false, error: 'id "ha-light" is taken by a built-in driver' });
    expect(reg.get('ha-light')).toBeDefined();
    // A match() that throws: no match (built-ins take over), recorded and toasted once.
    expect(owner(PIXELS)).toBe('ha-light');
    expect(owner('light.studio_desk')).toBe('js-ok');
    expect(toasts.filter((t) => t.includes('g-match-throws.mjs'))).toHaveLength(1);
    expect(toasts).toContain('Driver b-throws.mjs: boom at load');
  });

  it('JS driver: load, ctx and apply', async () => {
    await writeFile(
      path.join(dir, 'js.mjs'),
      `export default {
        id: 'js-pixels', name: 'JS pixels', minIntervalMs: 120,
        match: (light, ctx) => light.platform === 'esphome' && ctx.state(light.id)?.state === 'on',
        caps: () => ({ colour: true, white: false, brightness: true, maxStops: 9, effects: ['A', 3] }),
        async apply(cmd, ctx) {
          ctx.log.debug('apply', cmd.lightId, ctx.settings.theme);
          await ctx.callService('light', 'turn_on', { rgb: cmd.hs }, { entity_id: cmd.lightId });
        },
      };`,
    );
    const status = await make().load();
    expect(status).toEqual([{ id: 'js-pixels', file: 'js.mjs', ok: true, lights: [PIXELS] }]);
    const d = reg.get('js-pixels')!;
    expect(d.minIntervalMs).toBe(120);
    expect(d.caps(byId.get(PIXELS)!, ctx)).toEqual({ colour: true, white: false, brightness: true, maxStops: 3, effects: ['A'] });
    const { ctx: c2, calls } = context(reg);
    await d.apply({ lightId: PIXELS, hs: [10, 1] }, c2);
    expect(calls).toEqual([{ domain: 'light', service: 'turn_on', data: { rgb: [10, 1] }, target: { entity_id: PIXELS } }]);
  });

  it('JS driver: apply times out and errors are recorded', async () => {
    await writeFile(path.join(dir, 'slow.mjs'), 'export default { id: "slow", match: (l) => l.id === "light.demo_pixels", apply: () => new Promise(() => {}) };');
    await writeFile(path.join(dir, 'fails.mjs'), 'export default { id: "fails", match: (l) => l.id === "light.studio_desk", async apply() { throw new Error("device offline"); } };');
    const drivers = make(50);
    await drivers.load();
    await expect(reg.get('slow')!.apply({ lightId: PIXELS, hs: [1, 1] }, ctx)).rejects.toThrow('apply() timed out after 0.05 s');
    await expect(reg.get('fails')!.apply({ lightId: 'light.studio_desk', on: false }, ctx)).rejects.toThrow('device offline');
    // The other driver still works.
    expect(owner(PIXELS)).toBe('slow');
    const st = Object.fromEntries(drivers.status().map((s) => [s.id, s]));
    expect(st.slow).toMatchObject({ ok: true, error: 'apply(light.demo_pixels): apply() timed out after 0.05 s' });
    expect(st.fails).toMatchObject({ ok: true, error: 'apply(light.studio_desk): device offline' });
  });

  it('reload picks up changed, added and removed files', async () => {
    const drivers = make();
    await writeFile(path.join(dir, 'a.yaml'), 'id: first\nmin_interval_ms: 150\nmatch: { entities: [light.demo_pixels] }\nactions: { turn_on: { service: light.turn_on } }');
    await writeFile(path.join(dir, 'b.mjs'), 'export default { id: "js-v1", match: (l) => l.id === "light.studio_desk", async apply() {} };');
    await drivers.load();
    expect(reg.get('first')?.minIntervalMs).toBe(150);
    expect(owner('light.studio_desk')).toBe('js-v1');

    await writeFile(path.join(dir, 'a.yaml'), 'id: second\nmin_interval_ms: 300\nmatch: { entities: [light.demo_pixels] }\nactions: { turn_on: { service: light.turn_on } }');
    await writeFile(path.join(dir, 'b.mjs'), 'export default { id: "js-v2", match: (l) => l.id === "light.studio_desk", async apply() {} };');
    await writeFile(path.join(dir, 'c.yaml'), 'id: third\nmatch: { entities: [light.porch_lantern] }\nactions: { turn_on: { service: light.turn_on } }');
    const status = await drivers.load();
    expect(status.map((s) => s.id)).toEqual(['second', 'js-v2', 'third']);
    expect(reg.get('first')).toBeUndefined();
    expect(reg.get('second')?.minIntervalMs).toBe(300);
    expect(owner('light.studio_desk')).toBe('js-v2');

    await rm(path.join(dir, 'c.yaml'));
    expect((await drivers.load()).map((s) => s.id)).toEqual(['second', 'js-v2']);
    expect(owner('light.porch_lantern')).toBe('ha-light');
  });

  it('a missing folder means no user drivers', async () => {
    const drivers = new UserDrivers({ dir: path.join(dir, 'nope'), registry: reg, host: { settings: () => defaultSettings(), state: () => undefined }, lightsFor: () => [] });
    expect(await drivers.load()).toEqual([]);
  });
});
