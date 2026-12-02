// Settings: the ⋯ menu's quick switches (theme auto/day/night, Glow, Light icons), its "Settings" item (the full
// sheet, settings-sheet.ts) and "Run setup again" (the setup wizard, wizard.ts, which this module also starts).
// All of it lives in the server's settings: a change is shown at once and sent as a `settings` patch; every
// `settings` broadcast (hello, after any change from any screen) is applied with applySettings().
import { $, $$, el } from './dom';
import { S } from './state';
import { refreshIcons, srv } from './settings-common';
import { buildSettingsSheet, renderSettingsSheet } from './settings-sheet';
import { closeMenu, closeSheet, openSheet } from './sheets';
import { applyTheme, setThemePref, themePref, type ThemePref } from './theme';
import type { Settings } from './types';
import { initWizard, openWizard } from './wizard';
import { onRecv, send } from './ws';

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
  renderSettingsSheet();
}
/** The server's settings arrived (hello or a `settings` broadcast). */
export function applySettings(s: Settings) {
  const icons = JSON.stringify(S.settings.lightIcons ?? {}) !== JSON.stringify(s.lightIcons ?? {});
  S.settings = s;
  setFlag('glow', '#glowB', s.glow !== false);
  setFlag('icons', '#iconsB', !!s.icons);
  if (icons) { for (const [id, k] of Object.entries(s.lightIcons ?? {})) { const l = S.lights.get(id); if (l) l.icon = k; } refreshIcons(); }
  applyTheme(); renderSettings();
}
function flip(k: 'glow' | 'icons') {
  const on = !root.classList.contains(k); S.settings[k] = on; setFlag(k, k === 'glow' ? '#glowB' : '#iconsB', on); patch({ [k]: on }); renderSettingsSheet();
}
function theme(t: ThemePref) { setThemePref(t); patch({ theme: t }); renderSettings(); redraw(); }
function runSetup() { closeMenu(); closeSheet(); openWizard(0); }

export function initSettings(onRedraw: () => void) {
  setFlag('glow', '#glowB', get('huey.glow', true));
  setFlag('icons', '#iconsB', get('huey.icons', true));
  redraw = onRedraw;
  $('#glowB').onclick = (e) => { e.stopPropagation(); flip('glow'); };
  $('#iconsB').onclick = (e) => { e.stopPropagation(); flip('icons'); };
  $$('#themeSeg button').forEach((b) => (b.onclick = (e) => { e.stopPropagation(); theme(b.dataset.t as ThemePref); }));
  // ⋯ → Settings: the full sheet
  const item = el('button', 'mi', '<span class="tx"><b>Settings</b><span>Rooms, lights, drivers, speed and more</span></span>');
  item.id = 'settingsB'; item.setAttribute('role', 'menuitem');
  $('#setupB').before(item);
  buildSettingsSheet({ runSetup, flip, theme: (t) => theme(t as ThemePref) });
  item.onclick = () => { renderSettingsSheet(); openSheet('#setSheet'); };
  $('#setupB').onclick = runSetup;
  // version and the user drivers' status come with hello and every settings broadcast
  onRecv((m) => {
    if (m.type === 'hello') { srv.version = m.version; srv.drivers = m.drivers ?? []; }
    if (m.type === 'settings') srv.drivers = m.drivers ?? [];
    if (m.type === 'hello' || m.type === 'settings' || m.type === 'snapshot') renderSettingsSheet();
  });
  initWizard();
  applyTheme(); renderSettings();
}
