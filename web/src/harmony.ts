/* Harmonies spread every picked colour, a strip counting as its N stops ("slots", in selection order).
   Complement and Triad repeat their 2 / 3 hues; Analogous spreads all the slots evenly over a narrow arc (32 degrees apart, 96 at most).
   Also: turning wheel colours into wire items (setMany) for each light. */
import { eqC, hsOf, isW, k2rgb, rgbOf, type C } from './colour';
import { L, S, canColor, canTake, computeGroups, rememberStops, rememberY, setStripPv, shiftStops, stopsOf, toLightK, touch, type Group, type Mode } from './state';
import type { Light, SetItem } from './types';
import { queue } from './ws';

export const OFF: Partial<Record<Mode, number[]>> = { comp: [0, 180], ana: [0, -32, 32], triad: [0, 120, 240] };
export const HM: [Mode, string, number[] | null, string][] = [['same', 'Same', [0], 'Same'], ['free', 'Free', null, 'Free'], ['comp', 'Complement', [0, 180], 'Comp'],
  ['ana', 'Analogous', [0, -32, 32], 'Analog'], ['triad', 'Triad', [0, 120, 240], 'Triad']];
export function hOff(m: Mode, k: number, n: number) {
  if (m === 'comp') return k % 2 ? 180 : 0;
  if (m === 'triad') return [0, 120, 240][k % 3]!;
  if (m === 'ana') { if (n < 2) return 0; const A = Math.min(32 * (n - 1), 96); return -A / 2 + (A * k) / (n - 1); }
  return 0;
}
export interface Slot { gi: number; j: number }
export const slots = (): Slot[] => S.groups.flatMap((g, i) => (g.kind === 'strip' ? stopsOf(g.key).map((_, j) => ({ gi: i, j })) : [{ gi: i, j: -1 }]));
export const nSlots = () => slots().length;
export const slotC = (s: Slot): C => { const g = S.groups[s.gi]!; return s.j >= 0 ? stopsOf(g.key)[s.j]! : S.gc[g.key]!; };
/** Same, or a harmony whose lead is a white: every puck sits on the first one */
export const collapsed = () => S.mode === 'same' || (S.mode !== 'free' && S.groups.length > 0 && isW(S.gc[S.groups[0]!.key]!));

/* ---------- wire ---------- */
export const wireHs = (c: C): [number, number] => { const q = isW(c) ? hsOf(rgbOf(c)) : c; return [Math.round(q.h * 10) / 10, Math.round(q.s) / 100]; };
const takes = (l: Light, c: C) => canTake(l, c) || (isW(c) && canColor(l) && l.available);
export function colourItem(l: Light, c: C): SetItem {
  if (isW(c) && l.caps.white) return { lightId: l.id, kelvin: toLightK(l, c.k) };
  if (isW(c)) return { lightId: l.id, hs: wireHs({ ...hsOf(k2rgb(toLightK(l, c.k))) }) };
  return { lightId: l.id, hs: wireHs(c) };
}
export function sendStrip(id: string, st: C[]) {
  const l = L(id);
  rememberStops(id, st);
  queue({ ...colourItem(l, st[0]!), stops: st.map(wireHs) });
}
/** Send a group's colour (gc) to its lights, predicting it locally. */
export function push(g: Group) {
  const c = S.gc[g.key]!;
  if (g.kind === 'strip') {
    const l = L(g.key); if (!takes(l, c)) return;
    const p = S.pvS[g.key], st = (p && eqC(p[0], c) ? p : shiftStops(g.key, c)).map((x) => ({ ...x }));
    setStripPv(g.key, st); sendStrip(g.key, st); return;
  }
  for (const id of g.ids) {
    const l = L(id); if (!takes(l, c)) continue;
    S.pv[id] = { ...c }; touch(id); rememberY(id, c); queue(colourItem(l, c));
  }
}
export function sendBri(ids: string[], v: number) {
  for (const id of ids) { S.pvB[id] = v; touch(id); queue({ lightId: id, brightness: Math.round(v) / 100 }); }
}
/** Lay the harmony over every slot; lead: slot 1's new colour (a drag), else slot 1 stays where it is. */
export function applyAll(send = true, lead?: C) {
  if (!S.groups.length) return;
  if (S.mode !== 'free') {
    const sl = slots(), n = sl.length, c0 = lead ?? slotC(sl[0]!);
    const st: Record<string, C[]> = {};
    for (const g of S.groups) if (g.kind === 'strip') st[g.key] = stopsOf(g.key).map((c) => ({ ...c }));
    const at = (k: number): C => (isW(c0) || S.mode === 'same' ? { ...c0 } : { h: (((c0.h - hOff(S.mode, 0, n) + hOff(S.mode, k, n)) % 360) + 360) % 360, s: c0.s });
    sl.forEach((s, k) => { const g = S.groups[s.gi]!; if (s.j >= 0) st[g.key]![s.j] = at(k); else S.gc[g.key] = at(k); });
    for (const [id, stops] of Object.entries(st)) { if (send) setStripPv(id, stops); S.gc[id] = { ...stops[0]! }; }
  }
  if (send) S.groups.forEach(push);
}
export function regroup() {
  computeGroups();
  if (nSlots() < 2 && OFF[S.mode]) S.mode = 'free';
  if (S.mode !== 'free') applyAll(false);
}

/** The harmony tile icon (round-2 drawings). */
export const hsvg = (offs: number[] | null) => {
  const p = (o: number) => { const a = ((o - 90) * Math.PI) / 180; return [(13 + 10 * Math.cos(a)).toFixed(2), (13 + 10 * Math.sin(a)).toFixed(2)]; };
  return `<svg viewBox="0 0 26 26" aria-hidden="true"><circle cx="13" cy="13" r="10" fill="none" stroke="currentColor" stroke-opacity=".35" stroke-width="1.5"/>${(offs ?? [-70, 40, 160])
    .map((o) => { const [x, y] = p(o); return `<circle cx="${x}" cy="${y}" r="3.2" fill="${offs ? 'currentColor' : 'var(--hbg)'}" stroke="currentColor" stroke-width="1.5"/>`; }).join('')}${offs && offs.length > 1
    ? `<path d="${offs.map((o, i) => { const [x, y] = p(o); return (i ? 'L' : 'M') + x + ' ' + y; }).join('')}${offs.length > 2 ? 'Z' : ''}" fill="none" stroke="currentColor" stroke-width="1"/>` : ''}</svg>`;
};
