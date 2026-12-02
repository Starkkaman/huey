// Day / night via the data-mode attribute. The theme preference (auto / day / night) lives in the server's settings;
// Auto follows the house (the snapshot's `sun`), falling back to prefers-color-scheme until the server has told us.
// localStorage only caches the last known preference so the first paint doesn't flash.
import { S } from './state';
import type { Theme } from './types';

export type ThemePref = Theme;
const KEY = 'huey.theme';
const mq = matchMedia('(prefers-color-scheme: dark)');
let onChange: () => void = () => {};

function cached(): ThemePref {
  try { const v = localStorage.getItem(KEY); if (v === 'day' || v === 'night') return v; } catch { /* storage blocked */ }
  return 'auto';
}
export const themePref = (): ThemePref => S.settings.theme ?? cached();
/** Local part of a theme change; the caller sends the settings patch. */
export function setThemePref(p: ThemePref) {
  S.settings.theme = p;
  applyTheme();
}
export function applyTheme() {
  const pref = themePref();
  try { localStorage.setItem(KEY, pref); } catch { /* storage blocked */ }
  const m = pref !== 'auto' ? pref : S.sun ?? (mq.matches ? 'night' : 'day');
  const root = document.documentElement;
  if (root.dataset.mode !== m) { root.dataset.mode = m; onChange(); }
}
export function initTheme(changed: () => void) {
  onChange = changed;
  mq.addEventListener('change', applyTheme);
  applyTheme();
}
