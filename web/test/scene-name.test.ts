import { describe, expect, it } from 'vitest';
import { colourWord, sceneName, uniqueName } from '../src/scene-name';

describe('colourWord: hue → word table, whites by kelvin', () => {
  it('names hues with plain colour words', () => {
    expect(colourWord({ h: 0, s: 90 })).toBe('Red');
    expect(colourWord({ h: 22, s: 90 })).toBe('Orange');
    expect(colourWord({ h: 36, s: 90 })).toBe('Gold');
    expect(colourWord({ h: 58, s: 90 })).toBe('Yellow');
    expect(colourWord({ h: 120, s: 90 })).toBe('Green');
    expect(colourWord({ h: 180, s: 90 })).toBe('Teal');
    expect(colourWord({ h: 205, s: 90 })).toBe('Sky blue');
    expect(colourWord({ h: 235, s: 90 })).toBe('Deep blue');
    expect(colourWord({ h: 265, s: 90 })).toBe('Violet');
    expect(colourWord({ h: 300, s: 90 })).toBe('Purple');
    expect(colourWord({ h: 330, s: 90 })).toBe('Pink');
    expect(colourWord({ h: 355, s: 90 })).toBe('Red');
  });
  it('names whites warm or cool by kelvin; pale hues count as whites', () => {
    expect(colourWord({ k: 2700 }, 2700)).toBe('Warm white');
    expect(colourWord({ k: 6000 }, 6000)).toBe('Cool white');
    expect(colourWord({ k: 3000 })).toBe('Warm white');
    expect(colourWord({ h: 30, s: 10 })).toBe('Warm white');
    expect(colourWord({ h: 210, s: 10 })).toBe('Cool white');
  });
});

describe('sceneName: the one or two dominant colours', () => {
  it('one colour', () => {
    expect(sceneName([{ c: { h: 235, s: 90 }, w: 1 }, { c: { h: 240, s: 80 }, w: 0.5 }])).toBe('Deep blue');
    expect(sceneName([{ c: { k: 2700 }, kelvin: 2700, w: 1 }])).toBe('Warm white');
  });
  it('two colours, heavier first', () => {
    expect(sceneName([{ c: { h: 180, s: 90 }, w: 0.4 }, { c: { h: 36, s: 90 }, w: 1 }])).toBe('Gold + Teal');
  });
  it('a minor third colour is left out; a tiny second one too', () => {
    expect(sceneName([{ c: { h: 36, s: 90 }, w: 1 }, { c: { h: 180, s: 90 }, w: 0.6 }, { c: { h: 0, s: 90 }, w: 0.2 }])).toBe('Gold + Teal');
    expect(sceneName([{ c: { h: 36, s: 90 }, w: 1 }, { c: { h: 180, s: 90 }, w: 0.1 }])).toBe('Gold');
  });
  it('nothing on', () => {
    expect(sceneName([])).toBe('All off');
  });
});

describe('uniqueName: duplicates get " 2", " 3"', () => {
  it('keeps a free name', () => expect(uniqueName('Gold', ['Relax'])).toBe('Gold'));
  it('numbers a taken one, ignoring case', () => {
    expect(uniqueName('Gold', ['gold'])).toBe('Gold 2');
    expect(uniqueName('Gold', ['Gold', 'Gold 2'])).toBe('Gold 3');
  });
  it('a name whose HA scene id is taken counts as a duplicate (same id would overwrite that scene)', () => {
    expect(uniqueName('Gold + Teal', ['gold_teal'])).toBe('Gold + Teal 2');
    expect(uniqueName('Deep blue', ['scene.deep_blue'])).toBe('Deep blue 2');
  });
});
