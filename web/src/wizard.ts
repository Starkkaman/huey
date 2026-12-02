// First-run setup wizard: full screen on phones, a centred 560px card on tablets/desktops. Opens when hello says
// wizardDone is false, and from Settings → Run setup again. Five steps: Welcome, Your lights (hiddenLights),
// Fixtures (lightIcons, icons), Try it (the real wheel with coach marks, wizard-tour.ts) and Done (`wizardDone`).
// The open step survives a reload (sessionStorage). Skip setup also sends `wizardDone`.
import { $, el, esc } from './dom';
import { I } from './icons';
import { regroup } from './harmony';
import { S, changed } from './state';
import { capsText, iconKey, iconName, iconRow, iconSvg, ICONS, orderedRooms, patch, roomName, setHidden, setIcon, tags } from './settings-common';
import type { Light } from './types';
import { enterTour, leaveTour, renderTour } from './wizard-tour';
import { onRecv, send } from './ws';

const KEY = 'huey.wizard';
const GUIDE = 'https://github.com/Starkkaman/huey/blob/main/docs/DRIVERS.md';
const STEPS = ['Welcome', 'Your lights', 'Fixtures', 'Try it', 'Done'];
let step = -1; // -1 = closed
const collapsed = new Set<string>();
let picking: string | null = null;

const stored = (): number | null => { try { const v = sessionStorage.getItem(KEY); return v == null ? null : Math.max(0, Math.min(4, +v || 0)); } catch { return null; } };
const store = (n: number | null) => { try { if (n == null) sessionStorage.removeItem(KEY); else sessionStorage.setItem(KEY, String(n)); } catch { /* storage blocked */ } };
export const wizardOpen = () => step >= 0;

export function initWizard() {
  const w = el('div', 'wz');
  w.id = 'wz'; w.hidden = true; w.setAttribute('role', 'dialog'); w.setAttribute('aria-label', 'Set up Huey');
  w.innerHTML = `<div class="wz-card">
    <div class="wz-top"><div class="wz-dots" aria-hidden="true">${STEPS.map(() => '<i></i>').join('')}</div><span class="kick wz-of" id="wzOf"></span><button class="wz-skip" id="wzSkip">Skip setup</button></div>
    <div class="wz-body" id="wzBody"></div>
    <div class="wz-foot"><button class="key" id="wzBack">Back</button><button class="key go" id="wzNext">Next</button></div>
  </div>`;
  document.body.append(w, Object.assign(el('div', 'wz-ring'), { id: 'wzRing', hidden: true }));
  $('#wzSkip').onclick = () => finish();
  $('#wzBack').onclick = () => go(step - 1);
  $('#wzNext').onclick = () => (step === 4 ? finish() : go(step + 1));
  const again = stored();
  if (again != null) openWizard(again); // a reload in the middle of setup
  onRecv((m) => {
    if (m.type === 'hello' && !m.wizardDone && step < 0) openWizard(stored() ?? 0);
    if ((m.type === 'snapshot' || m.type === 'settings') && (step === 1 || step === 2)) render();
  });
}

export function openWizard(n = 0) {
  if (step < 0) { collapsed.clear(); picking = null; }
  $('#wz').hidden = false;
  go(n);
}
function go(n: number) {
  n = Math.max(0, Math.min(4, n));
  if (step === 3 && n !== 3) leaveTour();
  step = n; store(n); picking = null;
  render();
  if (n === 3) enterTour(); else $('#wzBody').scrollTop = 0;
  $<HTMLElement>(n === 4 ? '#wzNext' : '#wzBody').focus?.({ preventScroll: true });
}
function finish() {
  if (step === 3) leaveTour();
  step = -1; store(null);
  $('#wz').hidden = true; document.documentElement.classList.remove('wz-on');
  S.sel.clear(); regroup(); changed();
  send({ type: 'wizardDone' });
}

function render() {
  const w = $('#wz'), body = $('#wzBody');
  w.classList.toggle('try', step === 3);
  document.documentElement.classList.toggle('wz-on', step !== 3);
  w.setAttribute('aria-modal', String(step !== 3));
  w.querySelectorAll('.wz-dots i').forEach((d, i) => { d.classList.toggle('on', i === step); d.classList.toggle('done', i < step); });
  $('#wzOf').textContent = `Step ${step + 1} of 5`; $('#wz').setAttribute('aria-label', `Set up Huey: ${STEPS[step]}`);
  $('#wzBack').style.visibility = step === 0 ? 'hidden' : '';
  $('#wzNext').textContent = step === 4 ? 'Start' : 'Next';
  body.tabIndex = -1;
  const keep = body.scrollTop;
  if (step === 0) body.innerHTML = welcome();
  else if (step === 1) { body.replaceChildren(); lights(body); body.scrollTop = keep; }
  else if (step === 2) { body.replaceChildren(); fixtures(body); body.scrollTop = keep; }
  else if (step === 3) renderTour(body);
  else body.innerHTML = done();
}

/* ---------- 1. Welcome ---------- */
const welcome = () => `<div class="wz-hero"><div class="wz-wheel" aria-hidden="true"><i></i><i></i><i></i><b></b></div>
  <h1 class="wz-title">Huey</h1><p class="wz-lead">Every light in your home on one colour wheel.</p>
  <p class="wz-p">Choose your lights, give them icons and try the wheel. Nothing in your home changes until you say so.</p></div>`;

/* ---------- 2. Your lights ---------- */
function lights(body: HTMLElement) {
  body.insertAdjacentHTML('beforeend', `<h2 class="wz-h">Your lights</h2><p class="wz-p">Untick any light you don't want in Huey. Settings can bring it back later.</p>`);
  const hid = new Set(S.settings.hiddenLights ?? []), box = el('div', 'wz-rooms');
  for (const r of orderedRooms()) {
    const ls = r.lightIds.map((id) => S.lights.get(id)).filter((l): l is Light => !!l); if (!ls.length) continue;
    const n = ls.filter((l) => !hid.has(l.id)).length, open = !collapsed.has(r.id);
    const sec = el('section', 'wzr');
    sec.innerHTML = `<div class="wzr-hd"><button class="wzr-t" aria-expanded="${open}"><span class="car" aria-hidden="true">▾</span><span class="nm"></span><span class="kick">${n} of ${ls.length}</span></button>
      <button class="swb" role="switch" aria-checked="${n === ls.length}" aria-label="Include every light in ${esc(r.name)}"><span class="sw"></span></button></div>`;
    sec.querySelector('.nm')!.textContent = r.name;
    sec.querySelector<HTMLElement>('.wzr-t')!.onclick = () => { if (open) collapsed.add(r.id); else collapsed.delete(r.id); render(); };
    const swb = sec.querySelector<HTMLElement>('.swb')!;
    // Read the switch's own state and flip it now: a second tap before the server's settings broadcast must undo the first.
    swb.onclick = () => { const on = swb.getAttribute('aria-checked') === 'true'; swb.setAttribute('aria-checked', String(!on)); setHidden(ls.map((l) => l.id), on); };
    if (open) {
      const list = el('div', 'wzr-ls');
      for (const l of ls) {
        const row = el('label', 'brow', `<input type="checkbox"><span class="cb">${I.tick}</span><span class="t"><b><span class="nm"></span>${tags(l)}</b><span></span></span>`);
        row.querySelector('.nm')!.textContent = l.name; row.querySelector('.t > span')!.textContent = capsText(l) + (l.available ? '' : ' · offline');
        const inp = row.querySelector('input')!; inp.checked = !hid.has(l.id); inp.dataset.id = l.id;
        inp.onchange = () => setHidden([l.id], !inp.checked);
        list.append(row);
      }
      sec.append(list);
    }
    box.append(sec);
  }
  body.append(box);
  body.insertAdjacentHTML('beforeend', `<p class="wz-p wz-help">Missing a light, or a pixel strip Huey doesn't know? <a href="${GUIDE}" target="_blank" rel="noopener">See Drivers in Settings.</a></p>`);
}

/* ---------- 3. Fixtures ---------- */
function fixtures(body: HTMLElement) {
  body.insertAdjacentHTML('beforeend', `<h2 class="wz-h">Fixtures</h2><p class="wz-p">Each light gets a small drawing. Tap a light for the next icon, or open its list.</p>`);
  const hid = new Set(S.settings.hiddenLights ?? []), grid = el('div', 'wz-fix');
  const ls = orderedRooms().flatMap((r) => r.lightIds).map((id) => S.lights.get(id)).filter((l): l is Light => !!l && !hid.has(l.id));
  for (const l of ls) {
    const k = iconKey(l), t = el('div', 'fxt');
    t.innerHTML = `<button class="fxt-i" aria-label="${esc(l.name)}: ${esc(iconName(k))}. Tap for the next icon"><span class="ico">${iconSvg(k)}</span><span class="fxt-n"><b></b><span></span></span></button>
      <button class="iconb fxt-m" aria-expanded="${picking === l.id}" aria-label="Pick an icon for ${esc(l.name)}"><span class="car" aria-hidden="true">▾</span></button>`;
    t.querySelector('b')!.textContent = l.name; t.querySelector('.fxt-n span')!.textContent = `${roomName(l.roomId)} · ${iconName(k)}`;
    t.dataset.id = l.id;
    t.querySelector<HTMLElement>('.fxt-i')!.onclick = () => { const i = ICONS.findIndex((x) => x[0] === k); setIcon(l.id, ICONS[(i + 1) % ICONS.length]![0]); render(); };
    t.querySelector<HTMLElement>('.fxt-m')!.onclick = () => { picking = picking === l.id ? null : l.id; render(); };
    grid.append(t);
    if (picking === l.id) { const r = iconRow(l, (key) => { picking = null; setIcon(l.id, key); render(); }); r.classList.add('wide'); grid.append(r); }
  }
  body.append(grid);
  const on = !!S.settings.icons;
  const sw = el('button', 'mo slim', `<span class="tx"><b>Show icons on the wheel</b><span class="sub">On room dots and pucks too</span></span><span class="sw"></span>`);
  sw.id = 'wzIcons'; sw.setAttribute('role', 'switch'); sw.setAttribute('aria-checked', String(on));
  sw.onclick = () => { S.settings.icons = !on; document.documentElement.classList.toggle('icons', !on); patch({ icons: !on }); render(); };
  body.append(sw);
}

/* ---------- 5. Done ---------- */
const done = () => `<h2 class="wz-h">You're set</h2><p class="wz-p">Three things worth knowing:</p><ul class="wz-tips">
  <li><span class="ico">${I.dots}</span><span><b>Settings</b> live under ⋯ at the top: rooms, lights, icons, speed and this setup.</span></li>
  <li><span class="ico">${I.film}</span><span><b>Scenes and Effects</b> are the two keys beside it: your Home Assistant scenes, drift, colour sync and more.</span></li>
  <li><span class="ico">${I.bolt}</span><span><b>Unusual lights</b> such as pixel strips get a driver: Settings → Drivers explains how.</span></li></ul>`;
