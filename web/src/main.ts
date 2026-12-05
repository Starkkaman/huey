// Huey web app: wires the modules together, handles server messages, lays out phone vs tablet/kiosk/desktop.
import { $, toast } from './dom';
import { I } from './icons';
import { fxName, initEffects, renderFx } from './effects';
import { regroup } from './harmony';
import { initPucks, kick, renderHouseDots, resetLabels, syncPucks } from './pucks';
import { buildRooms, initRooms, renderBulbs, renderDots, renderRooms, toggleRoom } from './rooms';
import { clearSel, initRows, nOpen, renderRows, selName } from './rows';
import { applySettings, initSettings, renderSettings } from './settings';
import { initSheets, openSheet, relayoutSheets, renderScenes } from './sheets';
import { applyPatches, applySnapshot, avail, dropGone, changed, followLights, isOn, onChange, S, settle, shownLights, type Group } from './state';
import { applyTheme, initTheme } from './theme';
import type { ServerMessage } from './types';
import { makeWheel } from './wheel';
import { connect, haLink } from './ws';

const app = $('#app');
const isTab = () => app.classList.contains('tab');
const pickMsg = () => (isTab() ? 'Pick a room on the right first' : 'Pick a room below first');
const W = makeWheel($('#wheel'));

function selChanged() { regroup(); renderAll(); renderFx(); }
function renderAll() {
  if (!S.ready) return;
  buildRooms(); syncPucks();
  renderDots(); renderRooms(); renderBulbs(); renderRows(); renderScenes(); renderHouseDots();
  const ls = shownLights(), on = ls.filter((l) => avail(l) && isOn(l)).length;
  $('#kick').textContent = isTab() ? `${on} on · ${ls.length} lights` : `${on} of ${ls.length} on`;
  $('#roomsHint').textContent = `${on} on`;
  W.wrap.classList.toggle('quiet', !S.sel.size);
  W.hint.innerHTML = `${isTab() ? I.right : I.down}<b>${isTab() ? 'Pick a room on the right' : 'Pick a room below'}</b>`;
  W.hint.style.setProperty('--hy', Math.round(W.Ri * 0.66) + 'px');
  $('#fxKick').textContent = selName() ? 'For ' + selName() : 'Nothing picked';
  kick();
}
onChange(() => { followLights(); renderAll(); if ($('#fxSheet').classList.contains('open')) renderFx(); });

function onMessage(m: ServerMessage) {
  switch (m.type) {
    case 'hello': applySettings(m.settings); S.wizardDone = m.wizardDone; if (S.ready) settingsChanged(); break;
    case 'snapshot': applySnapshot(m); applyTheme(); regroup(); layout(); break; // replaces the whole state, any time
    case 'lights': applyPatches(m.lights); changed(); break;
    case 'ha': haLink(m.connected); break;
    case 'effects': S.effects = m.effects; renderFx(); changed(); break;
    case 'settings': applySettings(m.settings); if (S.ready) settingsChanged(); break;
    case 'toast': toast(m.text, m.kind); break;
    case 'result': if (!m.ok && m.error) toast(m.error, 'error'); break;
  }
}

/** Hidden lights (settings) may have changed: drop them from the selection and redraw. */
function settingsChanged() { dropGone(); regroup(); renderAll(); renderFx(); }

/* layout: phone first; tablets, kiosks and desktops get the two-column view */
function layout() {
  const w = innerWidth, h = innerHeight, tab = w >= 900 && h >= 560;
  for (const e of [app, document.body]) { e.classList.toggle('tab', tab); e.classList.toggle('phone', !tab); }
  const scenes = $('#scenes'), slot = $(tab ? '#scenesCard' : '#scenesSlotP');
  if (scenes.parentNode !== slot) slot.append(scenes);
  nOpen(false);
  if (tab) { const st = $('#stage'); W.size(Math.min(st.clientWidth - 8, st.clientHeight - 8, 640)); } else W.size(Math.min(w - 8, 440));
  relayoutSheets(); resetLabels(); renderAll(); renderFx();
}

initTheme(() => { W.draw(); W.invalidate(); renderSettings(); kick(); });
initSettings(() => { W.draw(); W.invalidate(); kick(); });
initSheets({ isTab, renderFx });
initRooms({ selChanged, openSheet, fxName });
initRows({ selChanged, renderAll, pickMsg, isTab, fxName });
initEffects({ isTab, selName, renderAll });
initPucks(W, {
  renderAll, renderFx, clearSel, pickMsg, fxName,
  tapOut(g: Group) {
    if (g.kind === 'room') [...S.sel].filter((id) => S.lights.get(id)?.roomId === g.key.slice(5) && S.lights.get(id)?.kind !== 'strip').forEach((id) => S.sel.delete(id));
    else g.ids.forEach((id) => S.sel.delete(id));
    selChanged();
  },
  pickRoom: (rid) => toggleRoom(rid, document.querySelector<HTMLElement>(`.rcard[data-room="${CSS.escape(rid)}"]`)),
});
addEventListener('resize', layout);
void document.fonts.ready.then(layout);
setInterval(() => { if (settle()) changed(); }, 250); // the server's state wins after 1.5 s without input
layout();
connect(onMessage);
