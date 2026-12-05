/* Pucks on the wheel, the strips' linked stop pucks, house dots, the frame loop (springs, labels, harmony line,
   brightness arc, glow; it runs only while something moves: kick() starts it) and the pointers (and keys: a puck is a
   slider, arrows nudge it): grab the nearest puck; elsewhere on the ring (or on a strip's line) spin the
   whole selection (round = hue, in/out = saturation); the arc round the top is brightness. */
import { clamp, css, gradCss, ink, isW, K0, K1, rgbOf, type C, type RGB } from './colour';
import { fixSvg } from './icons';
import { el, toast } from './dom';
import { OFF, applyAll, collapsed, hOff, push, sendBri, sendStrip, slots } from './harmony';
import {
  L, S, allIds, avail, canColor, canDim, cur, curB, followLights, hasStrip, isOn, isStrip, NS, rgbL, runOf, setStripPv, shown, shownLights, stopsOf, touch, type Group,
} from './state';
import type { Wheel } from './wheel';

interface Puck { el: HTMLElement; x: number; y: number; vx: number; vy: number; lw?: number }
interface Hold {
  empty?: boolean; x0: number; y0: number; gi: number; stop: number; tap: boolean; strip?: string;
  rot?: boolean; a0?: number; s0?: number; c0?: C[]; st0?: Record<string, C[]>; x?: number; y?: number;
}
export interface PuckHooks { renderAll(): void; renderFx(): void; clearSel(): void; tapOut(g: Group): void; pickRoom(roomId: string): void; pickMsg(): string; fxName(effect: string): string }

let W: Wheel, H: PuckHooks;
const pk: Record<string, Puck> = {};
const spk: Record<string, Puck[]> = {};
const held = new Map<number, Hold>();
let arcHold: number | false = false;
const TAP = 22; // a press this close to a puck's centre is a tap (takes it out of the selection) unless the finger moves 6px
const ang = (x: number, y: number) => (Math.atan2(y, x) * 180) / Math.PI;
const dragging = () => held.size > 0 || arcHold !== false;
const stripGroups = () => S.groups.filter((g) => g.kind === 'strip');

export function initPucks(w: Wheel, hooks: PuckHooks) {
  W = w; H = hooks;
  W.wrap.addEventListener('pointerdown', pdown);
  W.wrap.addEventListener('pointermove', pmove);
  W.wrap.addEventListener('pointerup', pup);
  W.wrap.addEventListener('pointercancel', pup);
  void document.fonts.ready.then(() => { resetLabels(); kick(); });
  kick();
}
export const resetLabels = () => [...Object.values(pk), ...Object.values(spk).flat()].forEach((p) => (p.lw = 0));
/** Keys on a focused puck: ←/→ hue (or warmer/cooler for a white), ↑/↓ saturation (warmer/cooler); Shift = a bigger step. */
function puckKey(key: string, ev: KeyboardEvent) {
  const gi = S.groups.findIndex((x) => x.key === key), g = S.groups[gi]; if (!g) return;
  const dx = ev.key === 'ArrowRight' ? 1 : ev.key === 'ArrowLeft' ? -1 : 0, dy = ev.key === 'ArrowUp' ? 1 : ev.key === 'ArrowDown' ? -1 : 0;
  if (!dx && !dy) return;
  ev.preventDefault();
  const c = S.gc[g.key]!, big = ev.shiftKey;
  const n: C = isW(c) ? { k: clamp(c.k + (dx || dy) * (big ? 500 : 100), K0, K1), y: c.y ?? 0 }
    : dx ? { h: (((c.h + dx * (big ? 30 : 5)) % 360) + 360) % 360, s: c.s } : { h: c.h, s: clamp(c.s + dy * (big ? 20 : 5), 30, 100) };
  takeOver(S.mode !== 'free' ? allIds() : g.ids);
  moveTo(gi, g.kind === 'strip' ? 0 : -1, n);
  allIds().forEach(touch); H.renderAll();
}
const valueText = (c: C) => (isW(c) ? `White ${c.k} K` : `Hue ${Math.round(c.h)}°, saturation ${Math.round(c.s)}%`);

/** Make the DOM pucks match the groups (one per group; a strip is N stop pucks with a hidden ghost). */
export function syncPucks() {
  for (const k of Object.keys(pk)) if (!S.groups.find((g) => g.key === k)) { pk[k]!.el.remove(); delete pk[k]; }
  for (const g of S.groups) {
    if (pk[g.key]) continue;
    const e = el('div', 'puck' + (g.kind === 'strip' ? ' pill ghost' : ''), '<span class="fi"></span><span class="lab"></span>');
    e.querySelector('.lab')!.textContent = g.name;
    if (g.kind !== 'strip') {
      e.tabIndex = 0; e.setAttribute('role', 'slider'); e.setAttribute('aria-label', g.name + ' colour');
      const key = g.key; e.addEventListener('keydown', (ev) => puckKey(key, ev));
    }
    if (g.kind !== 'room') e.querySelector('.fi')!.innerHTML = fixSvg(L(g.ids[0]!));
    e.dataset.key = g.key; W.pucks.append(e);
    const p = W.ptOf(S.gc[g.key]!); pk[g.key] = { el: e, x: p.x, y: p.y, vx: 0, vy: 0 };
  }
  const strips = new Set(stripGroups().map((g) => g.key));
  for (const id of Object.keys(spk)) if (!strips.has(id)) { spk[id]!.forEach((p) => p.el.remove()); delete spk[id]; }
  for (const id of strips) {
    const st = stopsOf(id), arr = (spk[id] ??= []);
    while (arr.length > st.length) arr.pop()!.el.remove();
    while (arr.length < st.length) {
      const j = arr.length, e = el('div', 'spk' + (j ? '' : ' lead'), j ? '' : '<span class="fi"></span><span class="lab"></span>');
      e.dataset.stop = String(j + 1); e.dataset.strip = id;
      if (!j) { e.querySelector('.fi')!.innerHTML = fixSvg(L(id)); e.querySelector('.lab')!.textContent = L(id).name; }
      W.pucks.append(e);
      const p = W.ptOf(st[j]!); arr.push({ el: e, x: p.x, y: p.y, vx: 0, vy: 0 });
    }
  }
}

/* ---------- pointers ---------- */
function nearest(x: number, y: number, exclude: Set<string>) {
  let best = -1, bd = 1e9, stop = -1;
  const one = collapsed();
  S.groups.forEach((g, i) => {
    if (g.kind === 'strip' || exclude.has(String(i)) || (one && i > 0)) return;
    const p = pk[g.key]; if (!p) return; const d = Math.hypot(p.x - x, p.y - y); if (d < bd) { bd = d; best = i; stop = -1; }
  });
  // stop pucks sit on top: within their own 13px they win, else a small handicap
  S.groups.forEach((g, i) => {
    if (g.kind !== 'strip') return;
    (spk[g.key] ?? []).forEach((p, j) => {
      if (exclude.has(g.key + ':' + j)) return;
      const d0 = Math.hypot(p.x - x, p.y - y), d = d0 <= 13 ? -1 : d0 + 3;
      if (d < bd) { bd = d; best = i; stop = j; }
    });
  });
  return { i: best, d: Math.max(0, bd), stop };
}
function takeOver(ids: string[]) {
  const names = [...new Set(ids.map(runOf).filter((e) => !!e).map((e) => H.fxName(e!.effect)))];
  if (names.length) { toast(names.join(' and ') + ' stopped here: you took over'); H.renderFx(); }
}
function nearLine(x: number, y: number) {
  const p = W.slink; if (!p.getAttribute('d')) return false;
  const len = p.getTotalLength(), S2 = W.S / 2;
  for (let i = 0; i <= 48; i++) { const q = p.getPointAtLength((len * i) / 48); if (Math.hypot(q.x - S2 - x, q.y - S2 - y) < 14) return true; }
  return false;
}
const pucksOf = (h: Hold): Puck[] => {
  const g = S.groups[h.gi]; if (!g) return [];
  return h.stop >= 0 ? [spk[g.key]?.[h.stop]].filter((p): p is Puck => !!p) : g.kind === 'strip' ? (spk[g.key] ?? []) : [pk[g.key]!];
};
const allPucks = () => [...S.groups.map((g) => pk[g.key]).filter((p): p is Puck => !!p), ...Object.values(spk).flat()];
function setBriAll(v: number) { sendBri(allIds(), v); }
function amove(e: PointerEvent) { const { x, y } = W.local(e); setBriAll(W.briAt(x, y)); }

function pdown(e: PointerEvent) {
  kick();
  if (!S.sel.size) { const d = hdotAt(e.clientX, e.clientY); if (d) { H.pickRoom(d.dataset.room!); return; } } // nearest house dot
  const { x, y } = W.local(e), r = Math.hypot(x, y);
  if (r > W.RA + 22) { if (S.sel.size) held.set(e.pointerId, { empty: true, x0: e.clientX, y0: e.clientY, gi: -1, stop: -1, tap: false }); return; } // empty corner: a tap clears
  if (r > W.R + 8) { // brightness arc
    if (!S.groups.length) { toast(S.sel.size ? 'On/off only: use the I/O paddle' : H.pickMsg()); return; }
    takeOver(allIds());
    try { W.wrap.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
    arcHold = e.pointerId; S.dragging = true; amove(e); return;
  }
  if (!S.groups.length) { toast(S.sel.size ? 'On/off only: use the I/O paddle' : H.pickMsg()); return; }
  const taken = new Set([...held.values()].map((h) => (h.stop >= 0 ? S.groups[h.gi]!.key + ':' + h.stop : String(h.gi))));
  if (S.mode !== 'free' && held.size) return;
  const near = nearest(x, y, taken), d = near.d; let i = near.i, stop = near.stop; if (i < 0) return;
  try { W.wrap.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
  // with a strip picked (2+ stops), anywhere on the ring but a puck, or on the line between its stops, spins every colour;
  // without one: Free spins, a harmony moves slot 1
  const multi = stripGroups().some((g) => NS(g.key) >= 2);
  const spin = multi ? d > 28 && (r >= W.Ri || nearLine(x, y)) : d > 40 && S.mode === 'free' && S.groups.length > 1 && r >= W.Ri;
  if (spin && !held.size) {
    takeOver(allIds());
    const st0: Record<string, C[]> = {};
    for (const g of stripGroups()) st0[g.key] = stopsOf(g.key).map((c) => ({ ...c }));
    held.set(e.pointerId, { rot: true, a0: ang(x, y), s0: W.satR(r), c0: S.groups.map((g) => ({ ...S.gc[g.key]! })), st0, x0: e.clientX, y0: e.clientY, gi: -1, stop: -1, tap: false });
    S.dragging = true; allPucks().forEach((q) => q.el.classList.add('drag')); return;
  }
  if (S.mode !== 'free' && d > 40) { i = 0; stop = S.groups[0]!.kind === 'strip' ? 0 : -1; }
  const h: Hold = { gi: i, stop, tap: d <= TAP, x0: e.clientX, y0: e.clientY };
  held.set(e.pointerId, h); S.dragging = true;
  pucksOf(h).forEach((q) => q.el.classList.add('drag'));
  if (!h.tap) { grab(h); pmove(e); }
}
function grab(h: Hold) { // the finger moved: take these lights back from whatever effect ran on them
  h.tap = false; const g = S.groups[h.gi]; if (!g) return;
  takeOver(S.mode !== 'free' ? allIds() : g.ids);
}
function pmove(e: PointerEvent) {
  if (arcHold === e.pointerId) return amove(e);
  const h = held.get(e.pointerId); if (!h || h.empty) return;
  kick();
  if (h.tap) { if (Math.hypot(e.clientX - h.x0, e.clientY - h.y0) < 6) return; grab(h); }
  const { x, y } = W.local(e);
  if (h.rot) {
    const da = ang(x, y) - h.a0!, ds = W.satR(Math.hypot(x, y)) - h.s0!;
    const tw = (c: C): C => (isW(c) ? { ...c } : { h: (((c.h + da) % 360) + 360) % 360, s: Math.round(clamp(c.s + ds, 30, 100)) });
    for (const [id, st] of Object.entries(h.st0!)) { setStripPv(id, st.map(tw)); sendStrip(id, S.pvS[id]!); }
    S.groups.forEach((g, i) => { if (g.kind !== 'strip' && h.c0![i]) { S.gc[g.key] = tw(h.c0![i]!); push(g); } });
    return;
  }
  const g = S.groups[h.gi]; if (!g) return;
  let p = W.colourAt(x, y), q = W.clampPt(x, y);
  // white-only lights: the dot stays in the white centre (on its edge when the finger is out on the ring)
  if (S.mode === 'free' && g.kind !== 'strip' && g.ids.every((id) => !canColor(L(id)))) {
    const r = Math.hypot(x, y), lim = W.Ri - 14, k = r > lim ? lim / r : 1;
    p = W.colourAt(x * k, y * k); q = W.ptOf(p);
  }
  h.x = q.x; h.y = q.y;
  moveTo(h.gi, h.stop, p);
}
/** Put group gi (stop `stop` of a strip) at colour p: a harmony turns the whole set, Free moves just this one. */
function moveTo(gi: number, stop: number, p: C) {
  const g = S.groups[gi]; if (!g) return;
  if (S.mode !== 'free') { // a harmony: any puck (a stop too) turns the whole set
    const sl = slots(), n = sl.length, k = Math.max(0, sl.findIndex((s) => s.gi === gi && s.j === (g.kind === 'strip' ? Math.max(0, stop) : -1)));
    applyAll(true, isW(p) || S.mode === 'same' ? p : { h: (((p.h - hOff(S.mode, k, n) + hOff(S.mode, 0, n)) % 360) + 360) % 360, s: p.s });
    return;
  }
  if (stop >= 0 && g.kind === 'strip') {
    const st = stopsOf(g.key).map((c) => ({ ...c })); st[stop] = p;
    setStripPv(g.key, st); sendStrip(g.key, st); return;
  }
  S.gc[g.key] = p; push(g);
}
function pup(e: PointerEvent) {
  if (arcHold === e.pointerId) { arcHold = false; S.dragging = dragging(); allIds().forEach(touch); return; }
  const h = held.get(e.pointerId); if (!h) return; held.delete(e.pointerId); S.dragging = dragging();
  if (h.empty) { if (Math.hypot(e.clientX - h.x0, e.clientY - h.y0) < 10) H.clearSel(); return; }
  if (h.rot) allPucks().forEach((q) => q.el.classList.remove('drag'));
  else pucksOf(h).forEach((q) => q.el.classList.remove('drag'));
  if (h.tap) { const g = S.groups[h.gi]; if (g) H.tapOut(g); return; } // a tap on a puck takes it out of the selection
  allIds().forEach(touch);
  H.renderAll();
}

/* ---------- house dots: nothing picked, every lit light in the house at its colour; tapping one picks its room ---------- */
let hdots: HTMLElement | null = null;
export function renderHouseDots() {
  hdots ??= W.wrap.appendChild(el('div', 'hdots'));
  // the "Pick a room" hint sits at --hy below the centre: dots keep off it
  const hw = (W.hint.offsetWidth || 190) / 2 + 12, hh = (W.hint.offsetHeight || 26) / 2 + 12, hy = W.Ri * 0.66;
  if (S.sel.size) { if (hdots.firstChild) hdots.innerHTML = ''; return; }
  const placed: { x: number; y: number }[] = [], frag = document.createDocumentFragment();
  for (const l of shownLights()) {
    if (!avail(l) || !isOn(l) || !S.rooms.some((r) => r.id === l.roomId && !r.hidden)) continue;
    const c: C = canDim(l) ? cur(l) : { k: 2600, y: 0 }, rgb = rgbL(l); let p = W.ptOf(c);
    for (let k = 1; k < 14 && placed.some((q) => Math.hypot(q.x - p.x, q.y - p.y) < 13); k++) { const o = W.ptOf(c), a = k * 2.4; p = { x: o.x + 8 * Math.sqrt(k) * Math.cos(a), y: o.y + 8 * Math.sqrt(k) * Math.sin(a) }; }
    if (Math.abs(p.x) < hw && Math.abs(p.y - hy) < hh) p = { x: p.x, y: p.y < hy ? hy - hh : hy + hh };
    placed.push(p);
    const d = el('button', 'hdot hit'); d.setAttribute('aria-label', `${l.name}: pick the room`); d.dataset.room = l.roomId; d.dataset.l = l.id;
    d.style.transform = `translate(${W.S / 2 + p.x}px,${W.S / 2 + p.y}px)`; d.style.setProperty('--c', css(rgb)); d.style.setProperty('--g', css(rgb, 0.6));
    d.innerHTML = `<span class="fi">${fixSvg(l)}</span>`; d.style.setProperty('--ink', ink(rgb));
    if (isStrip(l)) { const st = stopsOf(l.id); d.classList.add('hstrip'); d.style.setProperty('--grad', gradCss(st)); d.style.setProperty('--ink', ink(rgbOf(st[Math.min(1, st.length - 1)]!))); }
    d.onclick = (ev) => { if (ev.detail === 0) H.pickRoom(l.roomId); }; // keys (Enter/Space); pointers go through hdotAt
    frag.append(d);
  }
  hdots.replaceChildren(frag);
}
const HIT = 22; // a house dot answers within 22 px of its centre (a 44 px target); the nearest centre wins, so no overlaps
function hdotAt(cx: number, cy: number): HTMLElement | null {
  let best: HTMLElement | null = null, bd = HIT;
  for (const d of hdots?.querySelectorAll<HTMLElement>('.hdot') ?? []) {
    const r = d.getBoundingClientRect(), dd = Math.hypot(r.left + r.width / 2 - cx, r.top + r.height / 2 - cy);
    if (dd <= bd) { bd = dd; best = d; }
  }
  return best;
}

/* ---------- frame loop: runs while a finger is down or a puck is still springing, then stops until kick() ---------- */
const CREAM = (): RGB => (document.documentElement.dataset.mode === 'night' ? [232, 220, 192] : [176, 156, 112]);
const still = matchMedia('(prefers-reduced-motion: reduce)');
let fN = 0, raf = 0, calm = 0, moving = false;
/** Something may have changed: draw frames until everything has settled. */
export function kick() { calm = 0; if (!raf) raf = requestAnimationFrame(frame); }
const spring = (p: Puck, tg: { x: number; y: number }, hold: boolean) => {
  if (hold || still.matches) { p.x = tg.x; p.y = tg.y; p.vx = p.vy = 0; return; } // reduced motion: jump to place
  p.vx = (p.vx + (tg.x - p.x) * 0.16) * 0.74; p.vy = (p.vy + (tg.y - p.y) * 0.16) * 0.74; p.x += p.vx; p.y += p.vy;
  if (Math.abs(tg.x - p.x) + Math.abs(tg.y - p.y) < 0.3 && Math.abs(p.vx) + Math.abs(p.vy) < 0.05) { p.x = tg.x; p.y = tg.y; p.vx = p.vy = 0; } else moving = true;
};
function frame() {
  raf = 0; fN++; moving = false;
  if (!W.S) return; // layout() sizes the wheel and kicks
  followLights();
  const S2 = W.S / 2, hold: Record<number, Hold> = {}, sHold: Record<string, Hold> = {};
  held.forEach((h) => { if (h.x == null || h.tap || h.rot) return; const g = S.groups[h.gi]; if (!g) return; if (h.stop >= 0) sHold[g.key + ':' + h.stop] = h; else hold[h.gi] = h; });
  const one = collapsed(), f = (v: number) => v.toFixed(1);
  let link = '';
  for (const g of stripGroups()) {
    const st = stopsOf(g.key), sl = L(g.key), sOn = shown(sl), sk = sOn ? curB(sl) / 100 : 0, fx = !!runOf(g.key);
    if ((spk[g.key]?.length ?? 0) !== st.length) syncPucks();
    const arr = spk[g.key] ?? [];
    arr.forEach((p, j) => {
      const hh = sHold[g.key + ':' + j], c = st[j]; if (!c) return;
      spring(p, hh ? { x: hh.x!, y: hh.y! } : W.ptOf(c), !!hh);
      const rgb = rgbOf(c); p.el.style.transform = `translate(${S2 + p.x}px,${S2 + p.y}px)`; p.el.style.setProperty('--pc', css(rgb));
      p.el.style.setProperty('--pg', css(rgb, 0.3 + 0.5 * sk)); p.el.classList.toggle('lit', sOn); p.el.classList.toggle('wfx', fx);
      if (!j) p.el.style.setProperty('--ink', ink(rgb));
    });
    // the stops joined by one smooth curve (Catmull-Rom as cubic Béziers); 2 stops = a straight line, 1 = none
    const P = arr.map((q) => [S2 + q.x, S2 + q.y] as [number, number]);
    if (P.length >= 2) link += `M${f(P[0]![0])} ${f(P[0]![1])}` + P.slice(1).map((b, k) => {
      const a = P[k]!, a0 = P[k - 1] ?? a, b1 = P[k + 2] ?? b;
      return `C${f(a[0] + (b[0] - a0[0]) / 6)} ${f(a[1] + (b[1] - a0[1]) / 6)} ${f(b[0] - (b1[0] - a[0]) / 6)} ${f(b[1] - (b1[1] - a[1]) / 6)} ${f(b[0])} ${f(b[1])}`;
    }).join('');
    const gp = pk[g.key], s0 = arr[0]; if (gp && s0) { gp.x = s0.x; gp.y = s0.y; } // the ghost follows stop 1
  }
  if (W.slink.getAttribute('d') !== link) W.slink.setAttribute('d', link);
  S.groups.forEach((g, i) => {
    if (g.kind === 'strip') return; const p = pk[g.key]; if (!p) return;
    const hh = hold[i]; spring(p, hh ? { x: hh.x!, y: hh.y! } : W.ptOf(S.gc[g.key]!), !!hh);
    const rgb = rgbOf(S.gc[g.key]!), on = g.ids.map(L).filter(shown), k = on.length ? on.reduce((a, l) => a + curB(l), 0) / on.length / 100 : 0;
    p.el.style.transform = `translate(${S2 + p.x}px,${S2 + p.y}px)`;
    p.el.style.setProperty('--pc', css(rgb)); p.el.style.setProperty('--pg', css(rgb, 0.3 + 0.5 * k)); p.el.classList.toggle('lit', on.length > 0);
    p.el.classList.toggle('wfx', g.ids.some((id) => !!runOf(id)));
    if (g.kind === 'bulb') p.el.style.setProperty('--ink', ink(rgb));
    p.el.classList.toggle('hide', one && i > 0); p.el.tabIndex = one && i > 0 ? -1 : 0;
    const vt = valueText(S.gc[g.key]!);
    if (p.el.getAttribute('aria-valuetext') !== vt) { p.el.setAttribute('aria-valuetext', vt); p.el.setAttribute('aria-valuenow', String(isW(S.gc[g.key]!) ? (S.gc[g.key] as { k: number }).k : Math.round((S.gc[g.key] as { h: number }).h))); }
    (p.el.querySelector('.lab') as HTMLElement).style.display = S.groups.length > 1 && !one ? '' : 'none';
  });
  placeLabels(one);
  // harmony line through the slots: Complement / Triad join their first 2 / 3, Analogous runs along all of them
  const offs = OFF[S.mode];
  const hv = offs ? slots().filter((s) => !(one && s.gi > 0)).map((s) => { const g = S.groups[s.gi]!; return s.j >= 0 ? spk[g.key]?.[s.j] : pk[g.key]; }).filter((p): p is Puck => !!p) : [];
  const hn = S.mode === 'ana' ? hv.length : (offs ?? []).length;
  W.hline.setAttribute('d', hv.length > 1 ? hv.slice(0, hn).map((p, i) => (i ? 'L' : 'M') + (S2 + p.x) + ' ' + (S2 + p.y)).join('') + (S.mode === 'triad' && hv.length > 2 ? 'Z' : '') : '');
  arcAndGlow();
  calm = moving || dragging() ? 0 : calm + 1;
  if (calm < 3) raf = requestAnimationFrame(frame); // a few still frames, then stop (the glow updates every 2nd frame)
}
/* brightness arc: the fill runs through the picked lights' colours in selection order (a strip counts as its stops),
   mixed in OKLab between neighbours; nothing picked = the house average in cream */
function arcAndGlow() {
  const dims = allIds().map(L), litD = dims.filter(shown), glowOn = document.documentElement.classList.contains('glow');
  if (dims.length) {
    const v = Math.round(dims.reduce((a, l) => a + (shown(l) ? curB(l) : 0), 0) / dims.length);
    const cs = (litD.length ? litD : dims).flatMap((l) => (isStrip(l) ? stopsOf(l.id) : [cur(l)])), seen = new Set<string>(), stops: RGB[] = [];
    cs.forEach((c) => { const rgb = rgbOf(c).map((x) => Math.min(255, Math.round(x / 3) * 3)) as RGB, key = rgb.join(); if (!seen.has(key)) { seen.add(key); stops.push(rgb); } });
    W.showBri(v, stops, true, `BRIGHTNESS ${v}%`);
    if (!(fN % 2)) W.setGlow(glowOn && litD.length ? stops : [], v / 100);
  } else {
    const lit = shownLights().filter((l) => avail(l) && isOn(l) && canDim(l)), hv = lit.length ? Math.round(lit.reduce((a, l) => a + curB(l), 0) / lit.length) : 0;
    W.showBri(hv, [CREAM()], false, S.sel.size ? 'ON/OFF ONLY' : `HOUSE ${hv}%`);
    if (!(fN % 2)) W.setGlow(glowOn && lit.length ? lit.slice(0, 6).map((l) => rgbOf(cur(l))) : [], hv / 250);
  }
}
/* puck labels: below the puck (above it in the lower half), nudged sideways to stay inside; flip if that hits a label
   already placed or another puck, hide if both do */
function placeLabels(one: boolean) {
  if ((S.groups.length < 2 && !hasStrip()) || one) return;
  const placed: { x0: number; x1: number; y: number }[] = [], lim = W.S / 2 - 2, hh = 22;
  const dist = (x0: number, x1: number, y0: number, y1: number, q: Puck) => Math.hypot(Math.max(x0 - q.x, 0, q.x - x1), Math.max(y0 - q.y, 0, q.y - y1));
  const hitsPuck = (x0: number, x1: number, y0: number, y1: number, g: Group) => S.groups.some((o) => o !== g && o.kind !== 'strip' && !!pk[o.key] && dist(x0, x1, y0, y1, pk[o.key]!) < 21);
  const hitsStop = (x0: number, x1: number, y0: number, y1: number, g: Group) => Object.entries(spk).some(([id, arr]) => arr.some((q, j) => !(j === 0 && g.key === id) && dist(x0, x1, y0, y1, q) < (j ? 14 : 17)));
  for (const g of S.groups) {
    const p = g.kind === 'strip' ? spk[g.key]?.[0] : pk[g.key]; if (!p) continue;
    const lab = p.el.querySelector<HTMLElement>('.lab'); if (!lab) continue;
    if (!p.lw) p.lw = lab.offsetWidth;
    const w = p.lw || 90, r = g.kind === 'strip' ? (p.el.classList.contains('drag') ? 19 : 15) : p.el.classList.contains('drag') ? 26 : 20;
    const down: [number, boolean] = [p.y + r + 6, false], up: [number, boolean] = [p.y - r - 6 - hh, true], order = p.y > W.R * 0.35 ? [up, down] : [down, up];
    const dx = p.x - w / 2 < -lim ? -lim - (p.x - w / 2) : p.x + w / 2 > lim ? lim - (p.x + w / 2) : 0, x0 = p.x + dx - w / 2, x1 = x0 + w;
    const hit = (y: number) => placed.some((q) => x0 < q.x1 + 4 && x1 > q.x0 - 4 && Math.abs(q.y - y) < hh + 2) || hitsPuck(x0, x1, y, y + hh, g) || hitsStop(x0, x1, y, y + hh, g);
    const pick = order.find((o) => !hit(o[0])) ?? order[0]!;
    lab.classList.toggle('gone', !order.some((o) => !hit(o[0])) && placed.some((q) => x0 < q.x1 && x1 > q.x0 && Math.abs(q.y - pick[0]) < hh));
    p.el.classList.toggle('up', pick[1]); placed.push({ x0, x1, y: pick[0] });
    lab.style.transform = `translateX(calc(-50% + ${Math.round(dx)}px))`;
  }
}
