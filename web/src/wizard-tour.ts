// Setup wizard step 4, "Try it": the real wheel UI with one coach mark at a time (tap a room card, drag a dot, drag
// into the white centre, spin the ring, pick a harmony, open Effects). A mark advances when its action is done, or
// on "Next tip". Unless "Use my real lights" is on, the client is in preview mode: ws.ts drops every message that
// would change a light, local predictions are kept alive, and lights switched on/off locally are put back after.
// A tip that needs dots on the wheel says how to get them first (its `pick` text) until enough are there. While a
// sheet or panel is open the ring and the wheel's hint hide, and the panel shrinks to its tip and moves to a corner
// clear of the sheet (or hides when there is none).
import { $, $$ } from './dom';
import { S, changed } from './state';
import { closeSheet, openSheetId } from './sheets';
import type { ClientMessage } from './types';
import { onRecv, onSend, previewing, setPreview } from './ws';

interface Tip { text: string; target(): Rect | null; need?: number; pick?: string } // need: dots on the wheel
type Rect = { x: number; y: number; w: number; h: number; round?: boolean };
const isTab = () => document.body.classList.contains('tab');
const box = (e: Element | null | undefined): Rect | null => {
  if (!e) return null; const r = e.getBoundingClientRect();
  return r.width && r.height ? { x: r.left, y: r.top, w: r.width, h: r.height } : null;
};
const visible = (sel: string) => $$(sel).find((e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden');
function wheelPart(f: number): Rect | null { // f = share of the wheel's radius (1 = the whole wheel)
  const w = box($('#wheel')); if (!w) return null;
  const R = (w.w / 2 - 34) * f + (f >= 1 ? 30 : 6), cx = w.x + w.w / 2, cy = w.y + w.h / 2;
  return { x: cx - R, y: cy - R, w: 2 * R, h: 2 * R, round: true };
}
const dots = () => $$('#wheel .puck:not(.hide), #wheel .spk').length;
const tipText = (t: Tip) => (t.need && t.pick && dots() < t.need ? t.pick : t.text);
const TIPS: Tip[] = [
  { text: 'Tap a room card to pick all its lights. Tap again to let go.', target: () => box(visible(isTab() ? '#roomList .rr-main' : '#roomGrid .rcard')) },
  { text: 'Drag a dot round the ring to change its colour. Further out is richer.', target: () => wheelPart(1),
    need: 1, pick: 'Pick a room first, then drag one of its dots round the ring to change its colour.' },
  { text: 'Drag a dot into the white centre for whites: warm on the left, cool on the right.', target: () => wheelPart(0.56),
    need: 1, pick: 'Pick a room first, then drag a dot into the white centre for whites: warm on the left, cool on the right.' },
  { text: 'With two or more dots, drag the empty ring to spin every colour at once.', target: () => wheelPart(1),
    need: 2, pick: 'Pick two rooms (or a room with two lights), then drag the empty ring to spin every colour at once.' },
  { text: 'Pick a harmony to keep the colours in step as you drag.', target: () => box(visible('#harmBtns')) ?? box($('#optRow')) },
  { text: 'Open Effects for drift, colour sync and the built-in effects.', target: () => box($('#fxK')) },
];

let active = false, tip = 0, real = false, raf = 0, keep = 0;
let gesture: { spin: boolean; hs: boolean; k: boolean } | null = null;
const savedOn = new Map<string, boolean>();

function advance(from: number) { if (!active || tip !== from) return; tip++; renderTour($('#wzBody')); place(true); }

/** Preview on while the tour runs and real lights are off. */
function syncPreview() {
  const want = active && !real;
  if (want === previewing()) return;
  if (want) {
    savedOn.clear(); S.lights.forEach((l) => savedOn.set(l.id, l.on));
    setPreview(true);
    keep = window.setInterval(() => { // keep the local predictions: nothing will come back from the server
      const now = performance.now();
      for (const id of new Set([...Object.keys(S.pv), ...Object.keys(S.pvB), ...Object.keys(S.pvS)])) S.touched[id] = now;
    }, 200);
  } else {
    setPreview(false); clearInterval(keep);
    savedOn.forEach((on, id) => { const l = S.lights.get(id); if (l) l.on = on; });
    savedOn.clear(); changed(); // predictions settle back to the real state within 1.5 s
  }
}

export function enterTour() {
  active = true; tip = 0; gesture = null;
  syncPreview();
  $('#wzRing').hidden = false;
  cancelAnimationFrame(raf); raf = requestAnimationFrame(frame);
  place(true);
}
export function leaveTour() {
  active = false; syncPreview();
  cancelAnimationFrame(raf); $('#wzRing').hidden = true;
  closeSheet();
  const c = $('#wz').querySelector<HTMLElement>('.wz-card'); if (c) { c.removeAttribute('data-at'); unpark(c); }
  document.documentElement.classList.remove('wz-sheet');
}

export function renderTour(body: HTMLElement) {
  const n = TIPS.length, t = TIPS[tip];
  body.innerHTML = `<div class="wz-tip"><div class="wz-tipt"><span class="kick">${t ? `Tip ${tip + 1} of ${n}` : 'Tour done'}</span><p></p></div>
    ${t ? '<button class="key" id="wzTipN">Next tip</button>' : ''}</div>
    <div class="wz-real"><span class="pill" id="wzPill">Preview — your lights won't change</span>
    <button class="swb" id="wzReal" role="switch" aria-checked="${real}"><span class="swl">Use my real lights</span><span class="sw"></span></button></div>`;
  body.querySelector('p')!.textContent = t ? tipText(t) :"That's the wheel. Next when you're ready.";
  $('#wzPill').style.visibility = real ? 'hidden' : '';
  const nb = body.querySelector<HTMLElement>('#wzTipN'); if (nb) nb.onclick = () => advance(tip);
  $('#wzReal').onclick = () => { real = !real; syncPreview(); renderTour(body); };
}

/* ---------- where the panel goes, and the ring round the target ---------- */
let side = '';
function place(newTip = false) {
  const card = $('#wz').querySelector<HTMLElement>('.wz-card')!, ring = $('#wzRing');
  const t = TIPS[tip]?.target() ?? null;
  const tp = TIPS[tip], p = $('#wzBody').querySelector('.wz-tipt p');
  if (tp && p && p.textContent !== tipText(tp)) p.textContent = tipText(tp);
  // an open sheet: no ring or hint over it, and the panel shrinks into a free corner
  const sid = openSheetId(), sh = sid ? $(sid) : null;
  const sr = sh ? { x: sh.offsetLeft, y: sh.offsetTop, w: sh.offsetWidth, h: sh.offsetHeight } : null; // without the slide-in transform
  document.documentElement.classList.toggle('wz-sheet', !!sr);
  if (sr) { ring.hidden = true; park(card, sr); return; }
  if (card.classList.contains('mini')) { unpark(card); newTip = true; }
  if (newTip) {
    // bring the target into view, then put the panel on the other half of the screen
    if (t && !isTab() && (t.y < 0 || t.y + t.h > innerHeight)) scrollBy(0, t.y + t.h / 2 - innerHeight / 2);
    const r = TIPS[tip]?.target() ?? null;
    side = !r ? 'bottom' : isTab() ? (r.x + r.w / 2 > innerWidth / 2 ? 'left' : 'right') : r.y + r.h / 2 > innerHeight / 2 ? 'top' : 'bottom';
    card.dataset.at = side;
    if (!isTab()) fitPhone(card, r);
  }
  ring.hidden = !t;
  if (t) {
    const pad = t.round ? 0 : 6;
    Object.assign(ring.style, { left: t.x - pad + 'px', top: t.y - pad + 'px', width: t.w + 2 * pad + 'px', height: t.h + 2 * pad + 'px' });
    ring.classList.toggle('round', !!t.round);
  }
}
/** Phones: the panel goes at the bottom and the page scrolls so the wheel's ring (and the tip's target) sit above it. */
function fitPhone(card: HTMLElement, r: Rect | null) {
  card.dataset.at = side = 'bottom';
  const wb = $('#wheel').getBoundingClientRect(), R = wb.width / 2 - 34 + 4, ringBottom = wb.top + wb.height / 2 + R;
  const need = Math.max(ringBottom, r ? r.y + r.h : 0) - (card.offsetTop - 6);
  if (need > 0) scrollBy(0, need);
}
/** Shrink the panel to its tip and put it in the first corner clear of the sheet; hide it when no corner is. */
function park(card: HTMLElement, sr: Rect) {
  if (!card.classList.contains('mini')) { card.classList.add('mini'); card.dataset.at = 'park'; }
  const m = isTab() ? 12 : 8, nav = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--nav')) || 0;
  const w = card.offsetWidth, h = card.offsetHeight, xs = [innerWidth - w - m, m], ys = [innerHeight - h - m, nav + m];
  const hit = (x: number, y: number) => x < sr.x + sr.w && x + w > sr.x && y < sr.y + sr.h && y + h > sr.y;
  let at: [number, number] | null = null;
  for (const y of ys) for (const x of xs) if (!at && !hit(x, y)) at = [x, y];
  card.style.visibility = at ? '' : 'hidden';
  if (at) Object.assign(card.style, { left: at[0] + 'px', top: at[1] + 'px' });
}
function unpark(card: HTMLElement) {
  card.classList.remove('mini');
  for (const k of ['left', 'top', 'visibility'] as const) card.style[k] = '';
}
function frame() { if (!active) return; place(); raf = requestAnimationFrame(frame); }
addEventListener('resize', () => { if (active) place(true); });

/* ---------- noticing the actions ---------- */
function sentColour(m: ClientMessage) {
  if (!gesture) return;
  if (m.type === 'setMany') for (const i of m.items) { if (i.hs || i.stops) gesture.hs = true; if (i.kelvin != null) gesture.k = true; }
  if (m.type === 'set') { if (m.hs) gesture.hs = true; if (m.kelvin != null) gesture.k = true; }
  if (m.type === 'stops') gesture.hs = true;
}
onSend(sentColour);
onRecv((m) => { // the real state of lights switched locally during the preview
  if (!previewing()) return;
  if (m.type === 'lights') for (const p of m.lights) if (typeof p.on === 'boolean') savedOn.set(p.id, p.on);
  if (m.type === 'snapshot') { savedOn.clear(); S.lights.forEach((l) => savedOn.set(l.id, l.on)); }
});
document.addEventListener('pointerdown', (e) => {
  if (!active || !(e.target as Element).closest?.('#wheel')) return;
  const all = $$('#wheel .puck:not(.hide), #wheel .spk'), dr = all.filter((p) => p.classList.contains('drag'));
  gesture = { spin: all.length > 1 && dr.length === all.length, hs: false, k: false };
});
addEventListener('pointerup', () => {
  if (!gesture) return;
  const g = gesture;
  window.setTimeout(() => { // the last setMany frame leaves up to 34 ms after the finger
    if (gesture === g) gesture = null;
    if (tip === 1 && !g.spin && g.hs) advance(1);
    else if (tip === 2 && g.k) advance(2);
    else if (tip === 3 && g.spin && g.hs) advance(3);
  }, 120);
});
document.addEventListener('click', (e) => {
  if (!active) return;
  const t = e.target as Element;
  if (tip === 0 && t.closest?.('.rcard, .rr-main, .hdot')) window.setTimeout(() => { if (S.sel.size) advance(0); });
  if (tip === 4 && t.closest?.('#harmBtns .hb')) window.setTimeout(() => advance(4));
  if (tip === 5 && t.closest?.('#fxK')) window.setTimeout(() => advance(5));
});
