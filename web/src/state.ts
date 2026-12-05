// Client state: the server's model (rooms, lights, scenes, effects, sun), the selection, groups and local predictions.
// Predictions (pv = colour, pvB = brightness, pvS = strip stops) show a drag at once; the server's state wins again
// once a light has had no input for 1.5 s (PROTOCOL notes).
import { clamp, hsC, hsOf, isW, K0, K1, mixOk, rgbOf, lab, type C, type Hue } from './colour';
import type { ColourSource, EffectState, Light, LightPatch, Room, Scene, Settings, Snapshot, Sun } from './types';

export type Mode = 'same' | 'free' | 'comp' | 'ana' | 'triad';
export interface Group { key: string; name: string; kind: 'room' | 'bulb' | 'strip'; ids: string[] }

export const S = {
  ready: false,
  rooms: [] as Room[],
  lights: new Map<string, Light>(),
  scenes: [] as Scene[],
  sources: [] as ColourSource[],
  sun: null as Sun | null,
  effects: [] as EffectState[],
  settings: {} as Settings,
  wizardDone: true,
  sel: new Set<string>(),
  mode: 'free' as Mode,
  groups: [] as Group[],
  gc: {} as Record<string, C>,
  pv: {} as Record<string, C>,
  pvB: {} as Record<string, number>,
  pvS: {} as Record<string, C[]>,
  touched: {} as Record<string, number>,
  dragging: false,
};
export const IDLE_MS = 1500;

/* ---------- light helpers ---------- */
export const light = (id: string) => S.lights.get(id);
export const L = (id: string) => S.lights.get(id)!;
export const avail = (l: Light) => l.available;
export const isOn = (l: Light) => l.on;
export const canColor = (l: Light) => l.caps.colour;
export const canWhite = (l: Light) => l.caps.white || l.caps.colour;
export const canDim = (l: Light) => l.kind !== 'onoff' && (l.caps.brightness || l.caps.colour || l.caps.white);
export const isStrip = (l: Light | undefined) => !!l && l.kind === 'strip';
export const canTake = (l: Light, c: C) => avail(l) && canDim(l) && (isW(c) ? canWhite(l) : canColor(l));
export const roomOf = (id: string) => S.rooms.find((r) => r.id === id);
/** Lights hidden in settings (`hiddenLights`) are left out of the whole UI. */
export const hidden = (id: string) => !!S.settings.hiddenLights?.includes(id);
export const shownLights = () => [...S.lights.values()].filter((l) => !hidden(l.id));
export const roomLights = (r: Room) => r.lightIds.filter((id) => !hidden(id)).map(light).filter((l): l is Light => !!l);
export const roomIds = (rid: string) => { const r = roomOf(rid); return r ? roomLights(r).filter(avail).map((l) => l.id) : []; };
export const dimIds = (rid: string) => { const r = roomOf(rid); return r ? roomLights(r).filter((l) => avail(l) && canDim(l)).map((l) => l.id) : []; };
export const visibleRooms = () => S.rooms.filter((r) => !r.hidden && (!r.lightIds.length || roomLights(r).length > 0)).sort((a, b) => a.order - b.order);

// white on the disc: the disc runs K0..K1; each light maps that onto its own min..max kelvin
const kRange = (l: Light): [number, number] => [l.minKelvin ?? K0, l.maxKelvin ?? K1];
export const toLightK = (l: Light, k: number) => { const [a, b] = kRange(l); return Math.round(a + clamp((k - K0) / (K1 - K0), 0, 1) * (b - a)); };
export const toDiscK = (l: Light, k: number) => { const [a, b] = kRange(l); return Math.round(K0 + clamp((k - a) / Math.max(1, b - a), 0, 1) * (K1 - K0)); };

const yMem: Record<string, number> = {};
/** The server's colour of a light, on the wheel's scale. */
export function srvC(l: Light): C {
  if (l.mode === 'white' && l.kelvin) return { k: toDiscK(l, l.kelvin), y: yMem[l.id] ?? 0 };
  if (l.hs) return { h: l.hs[0], s: Math.round(l.hs[1] * 100) };
  return { k: toDiscK(l, l.kelvin ?? 2700), y: yMem[l.id] ?? 0 };
}
export const cur = (l: Light): C => S.pv[l.id] ?? srvC(l);
export const curB = (l: Light) => S.pvB[l.id] ?? Math.round(l.brightness * 100);
export const shown = (l: Light) => isOn(l) || !!S.pv[l.id];
export const rgbL = (l: Light) => (canDim(l) ? rgbOf(cur(l)) : rgbOf({ k: 2600 }));

/* ---------- strips: N stops (1..maxStops), 1 = solid ---------- */
const localStops: Record<string, C[]> = {}; // what we last sent, for servers that don't report stops
const spare: Record<string, C[]> = {};
const spacingM: Record<string, { dh: number; ds: number }[]> = {};
export const maxStops = (l: Light) => clamp(l.caps.maxStops ?? 3, 1, 3);
export function srvStops(l: Light): C[] {
  if (l.stops?.length) return l.stops.map(([h, s]) => ({ h, s: Math.round(s * 100) }));
  if (localStops[l.id]) return localStops[l.id]!;
  const c = srvC(l), q = hsC(c); // no stops known yet: three colours spread round stop 1
  return isW(c) ? [c, c, c] : [q, { h: (q.h + 330) % 360, s: q.s }, { h: (q.h + 300) % 360, s: q.s }];
}
export const stopsOf = (id: string): C[] => S.pvS[id] ?? srvStops(L(id));
export const NS = (id: string) => stopsOf(id).length;
export const spacing = (st: C[]) => { const q = st.map(hsC); return q.map((c) => ({ dh: ((c.h - q[0]!.h + 540) % 360) - 180, ds: c.s - q[0]!.s })); };
export function spacingOf(id: string) { const st = stopsOf(id); const sp = spacingM[id]; return sp && sp.length === st.length ? sp : (spacingM[id] = spacing(st)); }
/** stop 1 goes to c, the other stops keep their spacing (a white stop 1 makes the whole strip that white) */
export const shiftStops = (id: string, c: C): C[] => isW(c) ? spacingOf(id).map(() => ({ ...c })) : spacingOf(id).map((o) => ({ h: (((c.h + o.dh) % 360) + 360) % 360, s: clamp(c.s + o.ds, 30, 100) }));
export function setStripPv(id: string, st: C[]) {
  S.pvS[id] = st.map((c) => ({ ...c })); S.pv[id] = { ...st[0]! }; S.gc[id] = { ...st[0]! };
  if (st.every((c) => !isW(c))) spacingM[id] = spacing(st);
  touch(id);
}
export function rememberStops(id: string, st: C[]) { localStops[id] = st.map((c) => ({ ...c })); }
/** Colours picker: more stops go in between the two neighbours furthest apart (OKLab), at their OKLab middle; fewer come off the end. */
export function nStops(id: string, n: number): C[] {
  let st = stopsOf(id).map((c) => ({ ...c }));
  if (n === st.length) return st;
  if (n < st.length) { spare[id] = st.slice(n).concat(spare[id] ?? []).slice(0, 4); st = st.slice(0, n); }
  while (st.length < n) {
    if (st.length === 1) { const sp = spare[id]?.shift(), a = st[0]!; st.push(sp ? { ...sp } : isW(a) ? { ...a } : { h: (a.h + 40) % 360, s: a.s }); continue; }
    let gi = 0, gd = -1;
    for (let i = 0; i < st.length - 1; i++) {
      const A = lab(rgbOf(st[i]!)), B = lab(rgbOf(st[i + 1]!)), d = Math.hypot(A[0] - B[0], A[1] - B[1], A[2] - B[2]);
      if (d > gd + 1e-6) { gd = d; gi = i; }
    }
    const a = st[gi]!, b = st[gi + 1]!;
    st.splice(gi + 1, 0, isW(a) && isW(b) ? { k: Math.round((a.k + b.k) / 2 / 50) * 50 } : hsOf(mixOk(rgbOf(a), rgbOf(b), 0.5)));
  }
  spacingM[id] = spacing(st);
  return st;
}

/* ---------- predictions ---------- */
export function touch(id: string) { S.touched[id] = performance.now(); }
export function rememberY(id: string, c: C) { if (isW(c) && c.y != null) yMem[id] = c.y; }
/** Drop predictions for lights idle for 1.5 s (unless a finger is down): the server's state shows again. */
export function settle(now = performance.now()): boolean {
  if (S.dragging) return false;
  let changed = false;
  for (const id of new Set([...Object.keys(S.pv), ...Object.keys(S.pvB), ...Object.keys(S.pvS)])) {
    if (now - (S.touched[id] ?? 0) < IDLE_MS) continue;
    delete S.pv[id]; delete S.pvB[id]; delete S.pvS[id]; changed = true;
  }
  return changed;
}

/* ---------- model in ---------- */
export function applySnapshot(s: Snapshot) {
  S.rooms = s.rooms; S.scenes = s.scenes ?? []; S.sources = s.sources ?? []; S.sun = s.sun ?? null; S.effects = s.effects ?? [];
  S.lights = new Map(s.lights.map((l) => [l.id, l]));
  dropGone();
  S.ready = true;
}
/** Forget selected lights that went away or got hidden. */
export function dropGone() { for (const id of [...S.sel]) if (!S.lights.has(id) || hidden(id)) S.sel.delete(id); }
/** `lights` patches: changed fields; `null` means the field went away (e.g. hs after a switch to white). */
export function applyPatches(ps: LightPatch[]) {
  for (const p of ps) {
    const l = S.lights.get(p.id) as Record<string, unknown> | undefined; if (!l) continue;
    for (const [k, v] of Object.entries(p)) { if (v === null) delete l[k]; else l[k] = v; }
  }
}

/* ---------- one message per entity ---------- */
/** A light group and its members never both get a value in one message: the group alone when its listed members want
 *  the same; otherwise the members alone (members left out get the group's value). Duplicates merge. */
export function onePerEntity<T extends { lightId: string }>(items: T[]): T[] {
  const by = new Map<string, T>();
  for (const it of items) by.set(it.lightId, { ...(by.get(it.lightId) ?? {}), ...it });
  const val = (x: T) => { const o: Record<string, unknown> = { ...x }; delete o.lightId; return JSON.stringify(o, Object.keys(o).sort()); };
  for (const gid of [...by.keys()]) {
    const g = by.get(gid), members = g ? (light(gid)?.members ?? []) : [], listed = members.filter((m) => by.has(m));
    if (!g || !listed.length) continue;
    if (listed.every((m) => val(by.get(m)!) === val(g))) { listed.forEach((m) => by.delete(m)); continue; }
    by.delete(gid);
    for (const m of members) if (!by.has(m) && light(m)) by.set(m, { ...g, lightId: m });
  }
  return [...by.values()];
}
export const oneIds = (ids: string[]) => onePerEntity(ids.map((lightId) => ({ lightId }))).map((x) => x.lightId);

/* ---------- groups: follow the selection order; a strip is always its own group ---------- */
export function computeGroups() {
  const ls = [...S.sel].map(light).filter((l): l is Light => !!l && avail(l) && canDim(l));
  const plain = ls.filter((l) => !isStrip(l)), rooms = [...new Set(plain.map((l) => l.roomId))], seen = new Set<string>();
  const gs: Group[] = [];
  for (const l of ls) {
    if (isStrip(l)) gs.push({ key: l.id, name: l.name, kind: 'strip', ids: [l.id] });
    else if (rooms.length >= 2) {
      if (!seen.has(l.roomId)) { seen.add(l.roomId); gs.push({ key: 'room:' + l.roomId, name: roomOf(l.roomId)?.name ?? '', kind: 'room', ids: plain.filter((x) => x.roomId === l.roomId).map((x) => x.id) }); }
    } else gs.push({ key: l.id, name: l.name, kind: 'bulb', ids: [l.id] });
  }
  S.groups = gs;
  for (const g of gs) S.gc[g.key] = leadC(g);
}
export function leadC(g: Group): C {
  if (g.kind === 'strip') return { ...stopsOf(g.key)[0]! };
  const ls = g.ids.map(L), lead = ls.find((l) => isOn(l) && canColor(l)) ?? ls.find(isOn) ?? ls[0]!;
  return { ...cur(lead) };
}
/** Pucks of lights the user isn't touching follow their lights (server updates, effects). */
export function followLights() {
  if (S.dragging) return;
  const now = performance.now();
  for (const g of S.groups) if (g.ids.every((id) => now - (S.touched[id] ?? 0) >= IDLE_MS)) S.gc[g.key] = leadC(g);
}
export const hasStrip = () => S.groups.some((g) => g.kind === 'strip');
export const allIds = () => S.groups.flatMap((g) => g.ids);
export const selLights = () => [...S.sel].map(light).filter((l): l is Light => !!l);
export const selStrips = () => selLights().filter((l) => isStrip(l) && avail(l));

/* ---------- effects ---------- */
export const runOf = (id: string) => S.effects.find((e) => e.lightIds.includes(id));
export const hueOf = (c: C): Hue => hsC(c);

/* ---------- change notifications ---------- */
const subs: (() => void)[] = [];
export const onChange = (fn: () => void) => subs.push(fn);
let rq = 0;
export function changed() { if (!rq) rq = requestAnimationFrame(() => { rq = 0; subs.forEach((f) => f()); }); }
