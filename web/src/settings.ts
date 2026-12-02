// The ⋯ menu: theme (Auto / Day / Night), Glow (on by default) and Light icons (off by default), both per screen,
// and "Run setup again" (the setup wizard is a later task).
import { $, $$, toast } from './dom';
import { applyTheme, setThemePref, themePref, type ThemePref } from './theme';

const root = document.documentElement;
const get = (k: string, def: boolean) => { try { const v = localStorage.getItem(k); return v == null ? def : v === '1'; } catch { return def; } };
const put = (k: string, on: boolean) => { try { localStorage.setItem(k, on ? '1' : '0'); } catch { /* storage blocked */ } };

function setFlag(cls: 'glow' | 'icons', btn: string, on: boolean) {
  root.classList.toggle(cls, on); $(btn).setAttribute('aria-checked', String(on)); put('huey.' + cls, on);
}
export function renderSettings() {
  $$('#themeSeg button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.t === themePref())));
}
export function initSettings(redraw: () => void) {
  setFlag('glow', '#glowB', get('huey.glow', true));
  setFlag('icons', '#iconsB', get('huey.icons', false));
  $('#glowB').onclick = (e) => { e.stopPropagation(); setFlag('glow', '#glowB', !root.classList.contains('glow')); };
  $('#iconsB').onclick = (e) => { e.stopPropagation(); setFlag('icons', '#iconsB', !root.classList.contains('icons')); };
  $$('#themeSeg button').forEach((b) => (b.onclick = (e) => { e.stopPropagation(); setThemePref(b.dataset.t as ThemePref); renderSettings(); redraw(); }));
  $('#setupB').onclick = () => toast('Setup is coming in a later version');
  applyTheme(); renderSettings();
}
