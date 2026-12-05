/* The two fixed rows at the top: the selection row (summary, Clear, I/O paddle) and the options row (harmony tiles,
   the strips' compact "Colours N" key with its popover). Always there, always the same height: nothing below moves. */
import { css, clamp, isW, rgbOf } from './colour';
import { $, $$, el, shake, toast } from './dom';
import { HM, OFF, applyAll, hsvg, nSlots, wireHs } from './harmony';
import { L, S, oneIds, avail, canDim, cur, isOn, isStrip, maxStops, nStops, rememberStops, roomIds, roomOf, runOf, selLights, selStrips, setStripPv, stopsOf, touch } from './state';
import { nudgeBanner, online, send, unqueue } from './ws';

export interface RowHooks { selChanged(): void; renderAll(): void; pickMsg(): string; isTab(): boolean; fxName(e: string): string }
let H: RowHooks;

/** "Kitchen + TV Strip · 5 lights": rooms (or the one light) first, strips by their own name, then the count */
export function selParts() {
  const ls = selLights(); if (!ls.length) return { head: '', count: '' };
  if (ls.length === 1) return { head: ls[0]!.name, count: '' };
  const plain = ls.filter((l) => !isStrip(l)), strips = ls.filter(isStrip), rooms = [...new Set(plain.map((l) => l.roomId))];
  const rn = (id: string) => roomOf(id)?.name ?? 'Other';
  let head = plain.length === 1 ? plain[0]!.name : rooms.length === 1 ? rn(rooms[0]!) : rooms.length === 2 ? rooms.map(rn).join(' + ') : plain.length ? rooms.length + ' rooms' : '';
  if (strips.length) { const sn = strips.length === 1 ? strips[0]!.name : strips.length + ' strips'; head = head ? head + ' + ' + sn : sn; }
  const all = rooms.length === 1 && !strips.length ? roomIds(rooms[0]!).filter((i) => !isStrip(L(i))).length : 0;
  return { head, count: all && plain.length < all ? `${plain.length} of ${all} lights` : `${ls.length} lights` };
}
export const selName = () => { const p = selParts(); return p.head + (p.count ? ' · ' + p.count : ''); };

/* ---------- Clear + Undo (4 s) ---------- */
let undoSel: string[] | null = null, undoTm = 0;
export function clearSel() {
  if (!S.sel.size) return;
  undoSel = [...S.sel]; S.sel.clear(); H.selChanged();
  const t = $('#undoT'); document.querySelector('.toast')?.classList.remove('show');
  t.classList.add('show'); clearTimeout(undoTm); undoTm = window.setTimeout(() => t.classList.remove('show'), 4000);
}

/* ---------- Colours N popover ---------- */
const nIsOpen = () => !$('#nPop').hidden;
export function nOpen(on: boolean) {
  const nPop = $('#nPop'), nKey = $('#nKey');
  nPop.hidden = !on; nKey.setAttribute('aria-expanded', String(on)); if (!on) return;
  const k = nKey.getBoundingClientRect(), w = nPop.offsetWidth;
  nPop.style.left = Math.round(clamp(k.left, 8, innerWidth - w - 8)) + 'px'; nPop.style.top = Math.round(k.bottom + 6) + 'px';
  nPop.querySelector<HTMLElement>('[aria-pressed=true]')?.focus({ preventScroll: true });
}
const stripN = () => { const s = selStrips()[0]; return s ? stopsOf(s.id).length : 3; };
function setN(n: number) {
  for (const s of selStrips()) {
    const st = nStops(s.id, clamp(n, 1, maxStops(s)));
    setStripPv(s.id, st); touch(s.id); unqueue([s.id]); rememberStops(s.id, st);
    send({ type: 'stops', lightId: s.id, stops: st.map(wireHs) }); // only `stops`: the gradient's length is the point
  }
  if (S.mode !== 'free') applyAll(true);
  H.selChanged();
}

export function initRows(h: RowHooks) {
  H = h;
  $('#clrB').onclick = clearSel;
  $('#undoB').onclick = () => {
    clearTimeout(undoTm); $('#undoT').classList.remove('show'); if (!undoSel) return;
    S.sel.clear(); undoSel.forEach((i) => { if (S.lights.has(i)) S.sel.add(i); }); undoSel = null; H.selChanged();
  };
  $('#stage').addEventListener('click', (e) => { if (e.target === $('#stage')) clearSel(); });
  // power paddle
  $('#pad').onclick = () => {
    const ls = selLights().filter(avail); if (!ls.length) { toast(H.pickMsg()); return; }
    const on = !ls.some(isOn), ids = ls.map((l) => l.id), p0 = $('#pad');
    if (!online()) { shake(p0); nudgeBanner(); return; } // nothing can be sent: keep the real state, the banner says why
    if (!on) unqueue(ids);
    send({ type: 'power', lightIds: oneIds(ids), on });
    ls.forEach((l) => { l.on = on; });
    const p = $('#pad'); p.classList.remove('rock'); void p.offsetWidth; p.classList.add('rock'); H.renderAll();
  };
  // harmony tiles
  for (const [k, label, offs, short] of HM) {
    const b = el('button', 'hb', hsvg(offs) + `<span class="hl">${label}</span><span class="hs">${short}</span>`);
    b.dataset.m = k; b.setAttribute('aria-label', label);
    b.onclick = () => {
      if (nSlots() < 2) { toast('Pick two or more rooms or lights for a harmony'); return; }
      S.mode = k; if (S.mode !== 'free') applyAll(true); H.renderAll();
    };
    $('#harmBtns').append(b);
  }
  // Colours: a compact key; tapping it pops the 1-5 picker out over the wheel (fixed, so nothing reflows)
  const nKey = $('#nKey'), nPop = $('#nPop');
  nKey.onclick = (e) => { e.stopPropagation(); nOpen(!nIsOpen()); };
  $$('#nPop button').forEach((b) => (b.onclick = () => { setN(+b.dataset.n!); nOpen(false); nKey.focus({ preventScroll: true }); }));
  document.addEventListener('pointerdown', (e) => { if (nIsOpen() && !nPop.contains(e.target as Node) && !nKey.contains(e.target as Node)) nOpen(false); }, true);
  addEventListener('scroll', () => { if (nIsOpen()) nOpen(false); }, { passive: true });
  addEventListener('keydown', (e) => { if (e.key === 'Escape' && nIsOpen()) { nOpen(false); nKey.focus({ preventScroll: true }); } });
  $('#optRow').addEventListener('scroll', optEnd, { passive: true });
}
const optEnd = () => { const o = $('#optRow'); o.classList.toggle('atend', o.scrollLeft + o.clientWidth >= o.scrollWidth - 4); };

export function renderRows() {
  const ls = selLights(), sp = selParts();
  $('#selHead').textContent = sp.head ? sp.head.split(' + ').map((x) => x.replace(/ /g, ' ')).join(' + ') : 'Nothing selected';
  $('#selCnt').textContent = sp.count ? ' · ' + sp.count : '';
  const onN = ls.filter(isOn).length, hm = nSlots() > 1 ? HM.find((x) => x[0] === S.mode)![1] : '';
  const mv = [...new Set(ls.map((l) => runOf(l.id)).filter((e) => !!e).map((e) => H.fxName(e!.effect)))];
  const g0 = S.groups[0], wh = nSlots() > 1 && OFF[S.mode] && g0 && isW(S.gc[g0.key]!) ? 'whites: no harmony' : '';
  $('#selSmall').textContent = !ls.length ? (H.isTab() ? 'Pick a room on the right' : 'Pick a room below') : [`${onN} on`, !S.groups.length && 'on/off only', hm, wh, ...mv].filter(Boolean).join(' · ');
  $('#selRow').classList.toggle('none', !ls.length);
  const pad = $('#pad'), lit = ls.filter(isOn);
  pad.setAttribute('aria-pressed', String(lit.length > 0));
  pad.setAttribute('aria-label', `Power for the picked lights, ${lit.length ? 'On' : 'Off'}`);
  pad.style.setProperty('--lc', lit.length ? css(canDim(lit[0]!) ? rgbOfL(lit[0]!.id) : [255, 196, 137]) : 'transparent');
  $('#clrB').tabIndex = pad.tabIndex = ls.length ? 0 : -1;
  // options row: Colours N with a strip picked, harmony with 2+ slots; both scroll inside the row
  const hasS = selStrips().length > 0, few = nSlots() < 2, n = stripN(), nKey = $('#nKey');
  nKey.hidden = !hasS; $('#nVal').textContent = String(n);
  nKey.setAttribute('aria-label', `Strip colours: ${n}. Change`); if (!hasS && nIsOpen()) nOpen(false);
  const max = Math.max(1, ...selStrips().map(maxStops));
  $$('#nPop button').forEach((b) => { b.setAttribute('aria-pressed', String(+b.dataset.n! === n)); b.hidden = +b.dataset.n! > max; });
  $('#harmBtns').hidden = few;
  $$('#harmBtns button').forEach((b) => b.setAttribute('aria-pressed', String(!few && b.dataset.m === S.mode)));
  const oc = $('#optRow'), kind = (hasS ? 'n' : '') + (few ? '' : 'h');
  if (oc.dataset.kind !== kind) { oc.dataset.kind = kind; oc.scrollLeft = 0; }
  oc.classList.toggle('both', hasS && !few);
  optEnd();
}
const rgbOfL = (id: string) => rgbOf(cur(L(id)));
