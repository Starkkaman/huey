// Day / night via the data-mode attribute. Auto follows the house (the snapshot's `sun`), falling back to
// prefers-color-scheme until the server has told us; Day / Night are a per-screen override (localStorage).
import { S } from './state';

export type ThemePref = 'auto' | 'day' | 'night';
const KEY = 'huey.theme';
const mq = matchMedia('(prefers-color-scheme: dark)');
let pref: ThemePref = read();
let onChange: () => void = () => {};

function read(): ThemePref {
  try { const v = localStorage.getItem(KEY); if (v === 'day' || v === 'night') return v; } catch { /* storage blocked */ }
  return 'auto';
}
export const themePref = () => pref;
export function setThemePref(p: ThemePref) {
  pref = p;
  try { localStorage.setItem(KEY, p); } catch { /* storage blocked */ }
  applyTheme();
}
export function applyTheme() {
  const m = pref !== 'auto' ? pref : S.sun ?? (mq.matches ? 'night' : 'day');
  const root = document.documentElement;
  if (root.dataset.mode !== m) { root.dataset.mode = m; onChange(); }
}
export function initTheme(changed: () => void) {
  onChange = changed;
  mq.addEventListener('change', applyTheme);
  applyTheme();
}
