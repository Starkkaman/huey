import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isAllowedRemote, SUPERVISOR_INGRESS_IP } from '../src/ingress.js';
import { applySettingsPatch, defaultSettings, loadSettings, SettingsError } from '../src/settings.js';
import { Store } from '../src/store.js';

describe('Store', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'huey-store-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('loads 4–5 stop gradients and stop counts saved before 0.1.6 as their first 3', async () => {
    const five = [[0, 1], [60, 1], [120, 1], [240, 1], [300, 1]];
    await writeFile(path.join(dir, 'huey.json'), JSON.stringify({ version: 1, settings: { stripStops: { 'light.a': 5, 'light.b': 2 } }, stops: { 'light.a': five, 'light.b': [[10, 0.5]] } }));
    const data = await new Store(dir).load();
    expect(data.stops).toEqual({ 'light.a': five.slice(0, 3), 'light.b': [[10, 0.5]] });
    expect(data.settings.stripStops).toEqual({ 'light.a': 3, 'light.b': 2 });
  });

  it('round-trips settings and stops atomically', async () => {
    const store = new Store(dir);
    expect((await store.load()).settings).toEqual(defaultSettings());
    const settings = applySettingsPatch(store.data.settings, { theme: 'night', wizardDone: true, stripStops: { 'light.tv_strip': 3 } });
    await Promise.all([store.update({ settings }), store.update({ stops: { 'light.tv_strip': [[0, 1], [90, 0.5]] } })]);
    const raw = JSON.parse(await readFile(path.join(dir, 'huey.json'), 'utf8'));
    expect(raw).toMatchObject({ version: 1, settings: { theme: 'night', wizardDone: true }, stops: { 'light.tv_strip': [[0, 1], [90, 0.5]] } });
    expect(await readdir(dir)).toEqual(['huey.json']); // no temp files left
    const again = await new Store(dir).load();
    expect(again.settings).toMatchObject({ theme: 'night', wizardDone: true, stripStops: { 'light.tv_strip': 3 } });
  });

  it('reads scaffold files and drops invalid stored values', async () => {
    await writeFile(path.join(dir, 'huey.json'), JSON.stringify({ wizardDone: true, settings: { theme: 'purple', glow: false, junk: 1 } }));
    const data = await new Store(dir).load();
    expect(data.settings).toMatchObject({ wizardDone: true, theme: 'auto', glow: false });
    expect(data.settings).not.toHaveProperty('junk');
  });

  it('starts fresh from a corrupt file', async () => {
    await writeFile(path.join(dir, 'huey.json'), '{ not json');
    expect((await new Store(dir).load()).settings).toEqual(defaultSettings());
  });
});

describe('settings patches', () => {
  it('replaces scalars and lists, merges maps, null deletes', () => {
    let s = applySettingsPatch(defaultSettings(), { lightIcons: { 'light.a': 'lamp', 'light.b': 'spot' }, hiddenLights: ['light.c'] });
    s = applySettingsPatch(s, { lightIcons: { 'light.a': null }, hiddenLights: [], rateLimits: { drivers: { 'ha-light': 5 }, lights: { 'light.a': 99999 } } });
    expect(s.lightIcons).toEqual({ 'light.b': 'spot' });
    expect(s.hiddenLights).toEqual([]);
    expect(s.rateLimits).toEqual({ drivers: { 'ha-light': 50 }, lights: { 'light.a': 10000 } }); // clamped
    s = applySettingsPatch(s, { rateLimits: { transitionRatio: { 'ha-light': 0.7, wled: 5 } } });
    expect(s.rateLimits.transitionRatio).toEqual({ 'ha-light': 0.7, wled: 1 }); // clamped to 0.1..1
    s = applySettingsPatch(s, { rateLimits: { transitionRatio: { 'ha-light': null, wled: null } } });
    expect(s.rateLimits).toEqual({ drivers: { 'ha-light': 50 }, lights: { 'light.a': 10000 } });
    expect(() => applySettingsPatch(s, { rateLimits: { transitionRatio: { wled: 'fast' } } })).toThrow(/transitionRatio/);
  });

  it('rejects unknown keys and bad values without changing the base', () => {
    const base = defaultSettings();
    expect(() => applySettingsPatch(base, { nope: 1 })).toThrow(SettingsError);
    expect(() => applySettingsPatch(base, { theme: 'dark' })).toThrow(SettingsError);
    expect(() => applySettingsPatch(base, { stripStops: { 'light.a': 4 } })).toThrow(SettingsError);
    expect(() => applySettingsPatch(base, { palettes: [{ name: 'x', colours: ['red'] }] })).toThrow(SettingsError);
    expect(applySettingsPatch(base, { palettes: [{ name: 'Warm', colours: ['#ff8800', '#AA2200'] }] }).palettes).toHaveLength(1);
    expect(base).toEqual(defaultSettings());
    expect(loadSettings('garbage')).toEqual(defaultSettings());
  });
});

describe('ingress guard', () => {
  it('allows only the Supervisor ingress proxy and loopback in production', () => {
    expect(isAllowedRemote(SUPERVISOR_INGRESS_IP, false)).toBe(true);
    expect(isAllowedRemote(`::ffff:${SUPERVISOR_INGRESS_IP}`, false)).toBe(true);
    expect(isAllowedRemote('127.0.0.1', false)).toBe(true);
    expect(isAllowedRemote('203.0.113.7', false)).toBe(false);
    expect(isAllowedRemote(undefined, false)).toBe(false);
    expect(isAllowedRemote('203.0.113.7', true)).toBe(true);
  });
});
