// The ⋯ menu: theme (Auto / Day / Night), Glow and Light icons, and "Run setup again" (the setup wizard is a later
// task). These live in the server's settings: a change is shown at once and sent as a `settings` patch; every
// `settings` broadcast (hello, after any change from any screen) is applied with applySettings().
import { $, $$, toast } from './dom';
import { S } from './state';
import { applyTheme, setThemePref, themePref, type ThemePref } from './theme';
import type { Settings } from './types';
import { send } from './ws';

const root = document.documentElement;
const get = (k: string, def: boolean) => { try { const v = localStorage.getItem(k); return v == null ? def : v === '1'; } catch { return def; } };
const put = (k: string, on: boolean) => { try { localStorage.setItem(k, on ? '1' : '0'); } catch { /* storage blocked */ } };
let redraw: () => void = () => {};

function setFlag(cls: 'glow' | 'icons', btn: string, on: boolean) {
  const was = root.classList.contains(cls);
  root.classList.toggle(cls, on); $(btn).setAttribute('aria-checked', String(on)); put('huey.' + cls, on); // cache for the first paint
  if (was !== on) redraw();
}
const patch = (p: Partial<Settings>) => send({ type: 'settings', patch: p });

export function renderSettings() {
  $$('#themeSeg button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.t === themePref())));
}
/** The server's settings arrived (hello or a `settings` broadcast). */
export function applySettings(s: Settings) {
  S.settings = s;
  setFlag('glow', '#glowB', s.glow !== false);
  setFlag('icons', '#iconsB', !!s.icons);
  applyTheme(); renderSettings();
}
export function initSettings(onRedraw: () => void) {
  setFlag('glow', '#glowB', get('huey.glow', true));
  setFlag('icons', '#iconsB', get('huey.icons', true));
  redraw = onRedraw;
  const flip = (k: 'glow' | 'icons', btn: string) => {
    const on = !root.classList.contains(k); S.settings[k] = on; setFlag(k, btn, on); patch({ [k]: on });
  };
  $('#glowB').onclick = (e) => { e.stopPropagation(); flip('glow', '#glowB'); };
  $('#iconsB').onclick = (e) => { e.stopPropagation(); flip('icons', '#iconsB'); };
  $$('#themeSeg button').forEach((b) => (b.onclick = (e) => {
    e.stopPropagation(); const t = b.dataset.t as ThemePref; setThemePref(t); patch({ theme: t }); renderSettings(); redraw();
  }));
  $('#setupB').onclick = () => toast('Setup is coming in a later version');
  applyTheme(); renderSettings();
}
