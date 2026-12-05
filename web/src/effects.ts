/* The Effects pop-up. Tab Lights: Drift, Colour sync, built-in effects. Tab Strip (only while a strip is picked): the
   strip's native effects with search, speed, intensity and palettes. Effects run in the add-on: this sends
   effectStart / effectStop / effectParams and shows what the server reports in `effects`; pucks move with `lights`. */
import { gradCss } from './colour';
import { $, $$, el, toast } from './dom';
import { I } from './icons';
import { S, avail, canColor, canDim, dimIds, isStrip, light, roomLights, selLights, selStrips, stopsOf, visibleRooms } from './state';
import type { EffectState, Params } from './types';
import { send } from './ws';

export interface FxHooks { isTab(): boolean; selName(): string; renderAll(): void }
let H: FxHooks;

const EFX: { k: string; name: string; pv: string; dur?: boolean; d: (c: Cfg) => string }[] = [
  { k: 'breathe', name: 'Breathe', pv: 'breathe', d: () => 'Slow brightness swell' },
  { k: 'candle', name: 'Candle', pv: 'candle', d: () => 'Warm flicker' },
  { k: 'fireplace', name: 'Fireplace', pv: 'fire', d: () => 'Warm, layered flicker across lights' },
  { k: 'aurora', name: 'Aurora', pv: 'aurora', d: () => 'Slow greens, teals and violets' },
  { k: 'ocean', name: 'Ocean', pv: 'ocean', d: () => 'Blue and teal waves' },
  { k: 'sunset', name: 'Sunset fade', pv: 'sunset', dur: true, d: (c) => `Warms down and dims over ${c.duration} min` },
  { k: 'sunrise', name: 'Sunrise', pv: 'sunrise', dur: true, d: (c) => `Wake-up ramp over ${c.duration} min` },
  { k: 'party', name: 'Party', pv: 'party', d: () => 'Colour hops. Lights update about once a second' },
  { k: 'rainbow', name: 'Rainbow loop', pv: 'rainbow', d: () => 'The whole wheel, round and round' },
];
// UI values: speed slider 0..100 (50 = 1×), intensity %, duration min; sent as PROTOCOL "Effect params"
type Cfg = { speed: number; intensity: number; duration: number };
const cfg: Record<string, Cfg> = Object.fromEntries(EFX.map((e) => [e.k, { speed: 50, intensity: 60, duration: 20 }]));
const fxParams = (e: { k: string; dur?: boolean }, c: Cfg): Params =>
  ({ speed: c.speed / 100, intensity: c.intensity / 100, ...(e.dur ? { durationMin: c.duration } : {}) });
const drift = { lap: 20, spread: 'together' };
const sync = { source: '', rooms: new Set<string>(), range: 'softened', maxSat: 80, cap: 40, method: 'change', every: 8, transition: 2, pause: true };
const wl = { speed: 128, intensity: 128, palette: '' };
// featured native effects (WLED names) with their animated preview
const WFX: [string, string][] = [['Solid', 'solid'], ['Fire 2012', 'fire'], ['Pacifica', 'pacifica'], ['Aurora', 'aurora'], ['Rainbow', 'rainbow'], ['Colorloop', 'colorloop'],
  ['Twinkle', 'twinkle'], ['Chase', 'chase'], ['Breathe', 'breathe'], ['Lightning', 'lightning'], ['Plasma', 'plasma'], ['Meteor', 'meteor']];
const WPAL: Record<string, string | null> = { Default: 'linear-gradient(90deg,#ff3d3d,#ffd23d,#3dff8a,#3da5ff,#b43dff)', '* Color Gradient': null,
  Rainbow: 'linear-gradient(90deg,#ff4d4d,#ffb52e,#f5e04a,#45d06a,#3fb5e6,#6f62e8,#d45ad8)', Sunset: 'linear-gradient(90deg,#781e3c,#d9431b,#ff9f40,#ffd27a)',
  Ocean: 'linear-gradient(90deg,#0b2a63,#0e7490,#3fb5e6,#9fe7f5)', Forest: 'linear-gradient(90deg,#0d3b1e,#2e7d32,#7cb342,#c5e1a5)',
  Lava: 'linear-gradient(90deg,#1a0000,#8b0000,#ff2a00,#ffb000,#fff2c0)', Party: 'linear-gradient(90deg,#5b2bff,#ff2bd1,#ff5a2b,#ffb52b,#2bd1ff)' };

export function fxName(effect: string) {
  if (effect === 'drift') return 'Drift';
  if (effect === 'sync') return 'Colour sync';
  const e = EFX.find((x) => x.k === effect); if (e) return e.name;
  const n = S.effects.find((x) => x.effect === effect && x.native);
  return n ? String(n.params.fx ?? effect) : effect === 'native' ? 'Strip effect' : effect;
}
const running = (effect: string) => S.effects.find((e) => e.effect === effect && !e.native);
const nativeRun = () => S.effects.find((e) => e.native || e.effect === 'native');
const pickIds = () => selLights().filter((l) => avail(l) && canDim(l)).map((l) => l.id);
const roomsOf = (ids: string[]) => { const rs = [...new Set(ids.map((i) => light(i)?.roomId))].map((r) => S.rooms.find((x) => x.id === r)?.name ?? 'Other'); return rs.length <= 2 ? rs.join(' + ') : rs.length + ' rooms'; };
const start = (effect: string, lightIds: string[], params: Params) => send({ type: 'effectStart', effect, lightIds, params });
const stop = (r: EffectState | undefined) => { if (r) send({ type: 'effectStop', runId: r.runId }); };
const pTimers: Record<string, number> = {};
function params(r: EffectState | undefined, p: Params) { // live tweaks while running, at most ~6 a second
  if (!r) return; clearTimeout(pTimers[r.runId]); pTimers[r.runId] = window.setTimeout(() => send({ type: 'effectParams', runId: r.runId, params: p }), 160);
}
const rngP = (e: HTMLInputElement) => e.style.setProperty('--p', ((+e.value - +e.min) / (+e.max - +e.min)) * 100 + '%');
const lapOf = (v: number) => { const m = Math.exp((Math.log(120) * v) / 100); return m < 10 ? Math.round(m) : m < 60 ? Math.round(m / 5) * 5 : Math.round(m / 15) * 15; };
const lapTxt = (m: number) => (m < 60 ? m + ' min' : m % 60 ? Math.floor(m / 60) + ' h ' + (m % 60) + ' min' : m / 60 + ' h');
const spOf = (v: number) => Math.round(Math.pow(2, (v - 50) / 25) * 100) / 100; // slider 0..100 -> 0.25x .. 4x
const spTxt = (s: number) => (s >= 1 ? s.toFixed(s % 1 ? 1 : 0) : s.toFixed(2).replace(/0$/, '')) + '×';
const inp = (id: string) => $(id) as HTMLInputElement;
let fxTab: 'lights' | 'strip' = 'lights', fxOpen: string | null = null;
const NO_SRC = 'No colour sources yet — set one up in Settings';

const syncParams = (): Params => ({ sourceId: sync.source, range: sync.range, maxSat: sync.maxSat / 100, cap: sync.cap / 100, method: sync.method, everyS: sync.every, transitionS: sync.transition, pauseWhenPaused: sync.pause });
const syncIds = () => [...sync.rooms].flatMap(dimIds).filter((id) => canColor(light(id)!));
const wlParams = (fx: string): Params => ({ fx, speed: wl.speed, intensity: wl.intensity, ...(wl.palette ? { palette: wl.palette } : {}) });

export function initEffects(h: FxHooks) {
  H = h;
  $('#wBolt').innerHTML = I.bolt; $('#wSIco').innerHTML = I.search;
  $('#driftT .ic').innerHTML = I.wave; $('#syncT .ic').innerHTML = I.film;
  $$('#fxTabs button').forEach((b) => {
    b.onclick = () => { fxTab = b.dataset.t as 'lights' | 'strip'; $('#fxSheet .sh-body').scrollTop = 0; renderFx(); };
    b.onkeydown = (e) => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { fxTab = fxTab === 'lights' ? 'strip' : 'lights'; renderFx(); $(fxTab === 'lights' ? '#tabL' : '#tabS').focus(); } };
  });
  // Drift
  $('#driftT').onclick = () => {
    const r = running('drift'); if (r) { stop(r); return; }
    const ids = pickIds().filter((id) => canColor(light(id)!));
    if (!ids.length) { toast(pickIds().length ? "These lights can't do colour" : 'Pick what should drift first'); return; }
    start('drift', ids, { lapMin: drift.lap, spread: drift.spread });
  };
  inp('#lapR').oninput = () => { drift.lap = lapOf(+inp('#lapR').value); params(running('drift'), { lapMin: drift.lap }); renderFx(); };
  $$('#spreadSeg button').forEach((b) => (b.onclick = () => { drift.spread = b.dataset.v!; params(running('drift'), { spread: drift.spread }); renderFx(); }));
  // Colour sync
  $('#syncT').onclick = () => {
    const r = running('sync'); if (r) { stop(r); return; }
    if (!S.sources.length) { toast(NO_SRC); return; }
    if (!sync.rooms.size) { toast('Pick the rooms that should follow first'); return; }
    start('sync', syncIds(), syncParams());
  };
  const seg = (id: string, fn: (v: string) => void) => $$(id + ' button').forEach((b) => (b.onclick = () => { fn(b.dataset.v!); params(running('sync'), syncParams()); renderFx(); }));
  seg('#rangeSeg', (v) => (sync.range = v)); seg('#methSeg', (v) => (sync.method = v));
  for (const [id, k] of [['#satR', 'maxSat'], ['#capR', 'cap'], ['#everyR', 'every'], ['#trR', 'transition']] as const)
    inp(id).oninput = () => { sync[k] = +inp(id).value; params(running('sync'), syncParams()); renderFx(); };
  $('#pauseT').onclick = () => { sync.pause = !sync.pause; params(running('sync'), syncParams()); renderFx(); };
  // built-in effects
  for (const e of EFX) {
    const c = cfg[e.k]!, card = el('div', 'fxc'); card.dataset.k = e.k;
    card.innerHTML = `<button class="fxc-main" aria-expanded="false"><span class="pv pv-${e.pv}"></span><span class="fxc-t"><b></b><span class="run kick">Running</span></span><span class="fxc-d"></span></button>
    <div class="fxc-ctl">
      <label class="sl"><span class="lblrow"><span class="kick">Speed</span><span class="v sv"></span></span><input type="range" class="rng sr" min="0" max="100" step="1" value="50" aria-label="${e.name} speed"></label>
      <label class="sl"><span class="lblrow"><span class="kick">Intensity</span><span class="v iv"></span></span><input type="range" class="rng ir" min="0" max="100" step="5" value="${c.intensity}" aria-label="${e.name} intensity"></label>
      ${e.dur ? `<label class="sl"><span class="lblrow"><span class="kick">Duration</span><span class="v dv"></span></span><input type="range" class="rng dr" min="5" max="60" step="5" value="${c.duration}" aria-label="${e.name} duration"></label>` : ''}
      <div class="fxc-row"><span class="kick fxc-st"></span><button class="key stop">Stop</button><button class="key go startb">Start</button></div>
    </div>`;
    card.querySelector('b')!.textContent = e.name;
    const go = () => {
      const ids = pickIds(); fxOpen = e.k;
      if (!ids.length) { toast(H.isTab() ? 'Pick rooms on the right, then start it' : 'Pick rooms on the wheel, then start it'); renderFx(); return; }
      start(e.k, ids, fxParams(e, c)); renderFx();
    };
    const tweak = () => { params(running(e.k), fxParams(e, c)); renderFx(); };
    (card.querySelector('.fxc-main') as HTMLElement).onclick = () => { if (running(e.k)) { fxOpen = fxOpen === e.k ? null : e.k; renderFx(); return; } go(); };
    const q = (s: string) => card.querySelector(s) as HTMLInputElement;
    q('.sr').oninput = () => { c.speed = +q('.sr').value; tweak(); };
    q('.ir').oninput = () => { c.intensity = +q('.ir').value; tweak(); };
    if (e.dur) q('.dr').oninput = () => { c.duration = +q('.dr').value; tweak(); };
    (card.querySelector('.stop') as HTMLElement).onclick = () => stop(running(e.k));
    (card.querySelector('.startb') as HTMLElement).onclick = go;
    $('#fxGrid').append(card);
  }
  // the strip's native effects
  $('#wStop').onclick = () => stop(nativeRun());
  inp('#wSpR').oninput = () => { wl.speed = +inp('#wSpR').value; const r = nativeRun(); params(r, { speed: wl.speed }); renderFx(); };
  inp('#wInR').oninput = () => { wl.intensity = +inp('#wInR').value; const r = nativeRun(); params(r, { intensity: wl.intensity }); renderFx(); };
  inp('#wSearch').oninput = () => {
    const q = inp('#wSearch').value.trim().toLowerCase(), box = $('#wRes'); box.replaceChildren(); if (!q) return;
    const hits = stripEffects().filter((n) => n.toLowerCase().includes(q)), r = nativeRun();
    for (const n of hits.slice(0, 8)) {
      const b = el('button', 'chip'); b.textContent = n; b.setAttribute('aria-pressed', String(r?.params.fx === n));
      b.onclick = () => { startNative(n); inp('#wSearch').value = ''; box.replaceChildren(); }; box.append(b);
    }
    box.append(el('span', 'kick wcount', hits.length ? `${hits.length} match${hits.length > 1 ? 'es' : ''}${hits.length > 8 ? ' · showing 8' : ''}` : 'No effect by that name'));
  };
  $$('#fxSheet .rng').forEach((r) => r.addEventListener('input', () => rngP(r as HTMLInputElement)));
}
// Only what the server knows (it refuses unknown effects/palettes): the names every picked strip lists in its caps.
// A strip that lists none gets no native effects (WFX/WPAL only add previews to names the strip has).
const common = (lists: string[][]) => (lists.length ? lists.reduce((a, b) => a.filter((n) => b.includes(n))) : []);
const stripEffects = () => [...new Set(common(selStrips().map((s) => s.caps.effects ?? [])))];
const stripPalettes = () => [...new Set(common(selStrips().map((s) => s.caps.palettes ?? [])))];
function startNative(name: string) {
  const ids = selStrips().map((s) => s.id); if (!ids.length) return;
  const r = nativeRun(); if (r && r.params.fx === name) { stop(r); return; }
  start('native', ids, wlParams(name));
}

let wSig = '';
function buildStripTab() {
  const fx = stripEffects(), pals = stripPalettes(), s = JSON.stringify([fx, pals]); if (s === wSig) return; wSig = s;
  const lc = new Set(fx.map((n) => n.toLowerCase()));
  const leds = (n: number) => Array.from({ length: n }, (_, i) => `<i style="--i:${i}"></i>`).join('');
  const feat = WFX.filter(([n]) => lc.has(n.toLowerCase())), tiles = feat.length ? feat : fx.slice(0, 12).map((n): [string, string] => [n, 'solid']);
  $('#wGrid').replaceChildren(...tiles.map(([n, k]) => {
    const real = fx.find((x) => x.toLowerCase() === n.toLowerCase())!;
    const b = el('button', 'wt', `<span class="led lp-${k}">${leds(11)}</span><span class="wt-n"></span>`); b.dataset.w = real;
    b.querySelector('.wt-n')!.textContent = real; b.setAttribute('aria-pressed', 'false'); b.onclick = () => startNative(real); return b;
  }));
  const known = pals.filter((p) => p in WPAL), show = known.length ? known : pals.slice(0, 8);
  if (!wl.palette || !pals.includes(wl.palette)) wl.palette = pals.includes('* Color Gradient') ? '* Color Gradient' : show[0] ?? '';
  $('#wPal').replaceChildren(...show.map((p) => {
    const b = el('button', 'chip pal', '<i></i><span></span>'); b.dataset.p = p; b.lastChild!.textContent = p;
    const bg = WPAL[p]; if (bg) (b.firstChild as HTMLElement).style.background = bg;
    b.onclick = () => { wl.palette = p; params(nativeRun(), { palette: p }); renderFx(); }; return b;
  }));
  $('#wFacts').textContent = fx.length ? `${fx.length} effects · ${pals.length} palettes` : 'This strip lists no effects';
  inp('#wSearch').placeholder = `Search all ${fx.length} effects`;
}
let srcSig = '';
function buildSync() {
  const rooms = visibleRooms().filter((r) => roomLights(r).some((l) => avail(l) && canColor(l) && !isStrip(l)) || roomLights(r).some((l) => isStrip(l)));
  const s = JSON.stringify([S.sources, rooms.map((r) => [r.id, r.name])]); if (s === srcSig) return; srcSig = s;
  if (!sync.source && S.sources[0]) sync.source = S.sources[0].id;
  if (!sync.rooms.size && rooms[0]) sync.rooms.add(rooms[0].id);
  $('#syncSrc').replaceChildren(...S.sources.map((src) => {
    const b = el('button', 'chip'); b.textContent = src.name; b.dataset.src = src.id;
    b.onclick = () => { sync.source = src.id; params(running('sync'), syncParams()); renderFx(); }; return b;
  }));
  $('#syncRooms').replaceChildren(...rooms.map((r) => {
    const b = el('button', 'chip'); b.textContent = r.name; b.dataset.room = r.id;
    b.onclick = () => {
      if (sync.rooms.has(r.id)) sync.rooms.delete(r.id); else sync.rooms.add(r.id);
      const run = running('sync');
      if (run) { stop(run); if (sync.rooms.size) start('sync', syncIds(), syncParams()); }
      renderFx();
    };
    return b;
  }));
}

export function renderFx() {
  buildSync(); buildStripTab();
  const dr = running('drift'), sr = running('sync'), names = H.selName();
  $('#driftT').setAttribute('aria-pressed', String(!!dr)); $('#driftSub').classList.toggle('show', !!dr);
  const lr = inp('#lapR'); if (document.activeElement !== lr) lr.value = String(Math.round((Math.log(drift.lap) / Math.log(120)) * 100));
  $('#lapV').textContent = 'One lap every ' + lapTxt(drift.lap);
  $('#driftS').textContent = dr ? `${roomsOf(dr.lightIds)} · drifting` : 'Colours wander slowly round the wheel';
  $$('#spreadSeg button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.v === drift.spread)));
  const src = S.sources.find((x) => x.id === sync.source);
  $('#syncT').setAttribute('aria-pressed', String(!!sr)); $('#syncSub').classList.toggle('show', !!sr || !!S.sources.length);
  $('#syncB').textContent = src ? 'Sync with ' + src.name : 'Colour sync';
  $('#syncS').textContent = sr ? `${roomsOf(sr.lightIds)} follow ${src?.name ?? 'the source'}` : S.sources.length ? 'Rooms take their colours from a source' : NO_SRC;
  $('#syncSrcK').textContent = src ? `${src.kind === 'artwork' ? 'Artwork' : 'Sensor'} · ${src.entityId}` : '';
  $$('#syncSrc .chip').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.src === sync.source)));
  $$('#syncRooms .chip').forEach((b) => b.setAttribute('aria-pressed', String(sync.rooms.has(b.dataset.room!))));
  $$('#rangeSeg button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.v === sync.range)));
  $$('#methSeg button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.v === sync.method)));
  $('#everyRow').hidden = sync.method !== 'interval';
  inp('#satR').value = String(sync.maxSat); $('#satV').textContent = sync.maxSat + '%';
  inp('#capR').value = String(sync.cap); $('#capV').textContent = sync.cap >= 100 ? 'No cap' : 'Never above ' + sync.cap + '%';
  inp('#everyR').value = String(sync.every); $('#everyV').textContent = 'Every ' + sync.every + ' s';
  inp('#trR').value = String(sync.transition); $('#trV').textContent = sync.transition + ' s fade';
  $('#pauseT').setAttribute('aria-pressed', String(sync.pause));
  const strip = selStrips().length > 0;
  for (const card of $$('#fxGrid .fxc')) {
    const k = card.dataset.k!, e = EFX.find((x) => x.k === k)!, c = cfg[k]!, run = running(k), open = fxOpen === k;
    card.classList.toggle('running', !!run); card.classList.toggle('open', open); card.querySelector('.fxc-main')!.setAttribute('aria-expanded', String(open));
    card.querySelector('.fxc-d')!.textContent = e.d(c);
    const sp = spOf(c.speed); card.querySelector('.sv')!.textContent = spTxt(sp) + (k === 'party' && sp > 1 ? ' · capped at 1 hop/s' : '');
    card.querySelector('.iv')!.textContent = c.intensity + '%'; if (e.dur) card.querySelector('.dv')!.textContent = c.duration + ' min';
    card.querySelector('.fxc-st')!.textContent = run ? 'On ' + roomsOf(run.lightIds) : names ? 'Start on ' + names + (strip ? ' (the strip runs its own twin)' : '') : 'Pick rooms first';
    (card.querySelector('.stop') as HTMLElement).hidden = !run; (card.querySelector('.startb') as HTMLElement).hidden = !!run;
  }
  $('#fxHint').textContent = S.effects.filter((x) => EFX.some((e) => e.k === x.effect)).length ? '1 running' : '';
  // tabs: Strip only while a strip is picked; no tab bar at all without one
  if (!strip && fxTab === 'strip') { fxTab = 'lights'; $('#fxSheet .sh-body').scrollTop = 0; }
  $('#fxTabs').hidden = !strip;
  $('#tabL').setAttribute('aria-selected', String(fxTab === 'lights')); $('#tabS').setAttribute('aria-selected', String(fxTab === 'strip'));
  $('#tabL').tabIndex = fxTab === 'lights' ? 0 : -1; $('#tabS').tabIndex = fxTab === 'strip' ? 0 : -1;
  $('#pLights').hidden = fxTab !== 'lights'; $('#pStrip').hidden = fxTab !== 'strip';
  const s0 = selStrips()[0], st = s0 ? stopsOf(s0.id) : [];
  $('#wHint').textContent = st.length === 1 ? '1 colour · solid' : st.length ? st.length + ' colours' : '';
  const nr = nativeRun();
  $$('#wGrid .wt').forEach((b) => b.setAttribute('aria-pressed', String(nr?.params.fx === b.dataset.w)));
  if (st.length) { $('#wGrid').style.setProperty('--s1', gradCss([st[0]!])); $('#wGrid').style.setProperty('--s2', gradCss([st[Math.min(1, st.length - 1)]!])); }
  $('#wSt').textContent = nr ? `Running on the strip · ${String(nr.params.fx ?? '')}` : 'Pick an effect to run it on the strip';
  $('#wStop').hidden = !nr;
  inp('#wSpR').value = String(wl.speed); $('#wSpV').textContent = String(wl.speed); inp('#wInR').value = String(wl.intensity); $('#wInV').textContent = String(wl.intensity);
  $$('#wPal .pal').forEach((b) => { b.setAttribute('aria-pressed', String(wl.palette === b.dataset.p)); if (b.dataset.p === '* Color Gradient' && st.length) (b.firstChild as HTMLElement).style.background = gradCss(st); });
  $('#fxKick').textContent = names ? 'For ' + names : 'Nothing picked';
  $$('#fxSheet .rng').forEach((r) => rngP(r as HTMLInputElement));
}
