/* Rooms: 2-column cards with glowing bulb dots and mini LED strips (phones), list rows with the same tappable dots
   (tablets/desktop), and the bulb sheet (hold a room card). Tap = whole room, additive; tap a dot = that light. */
import { css, gradCss, ink, rgbOf } from './colour';
import { $, $$, el, esc, longPress, shake, toast } from './dom';
import { I, fixSvg } from './icons';
import { L, S, avail, canDim, cur, curB, isOn, isStrip, light, roomIds, roomLights, roomOf, rgbL, runOf, shown, stopsOf, visibleRooms } from './state';
import { cname } from './colour';
import { roomStatus } from './room-status';
import type { Light } from './types';

export interface RoomHooks { selChanged(): void; openSheet(id: string): void; fxName(effect: string): string }
let H: RoomHooks;
export function initRooms(h: RoomHooks) {
  H = h;
  $('#bAll').onclick = () => { if (bulbRoom) roomIds(bulbRoom).forEach((i) => S.sel.add(i)); H.selChanged(); };
  $('#bNone').onclick = () => { if (bulbRoom) roomIds(bulbRoom).forEach((i) => S.sel.delete(i)); H.selChanged(); };
}

export function toggleRoom(rid: string, e?: HTMLElement | null) {
  const ids = roomIds(rid);
  if (!ids.length) { toast((roomOf(rid)?.name ?? 'Room') + ': everything is offline'); if (e) shake(e); return; }
  const all = ids.every((i) => S.sel.has(i));
  ids.forEach((i) => (all ? S.sel.delete(i) : S.sel.add(i)));
  H.selChanged();
}
function pickBulb(id: string) { if (S.sel.has(id)) S.sel.delete(id); else S.sel.add(id); H.selChanged(); }

let sig = '';
/** (Re)build the cards and rows when the rooms or their lights change. */
export function buildRooms() {
  const rooms = visibleRooms();
  const s = JSON.stringify(rooms.map((r) => [r.id, r.name, roomLights(r).map((l) => [l.id, l.name, l.available, l.kind])]));
  if (s === sig) return; sig = s;
  const grid = $('#roomGrid'), list = $('#roomList');
  grid.replaceChildren(); list.replaceChildren();
  /** One tappable dot (bulb) or mini LED bar (strip) per available light, then "+N offline". */
  const fillDots = (box: Element, ls: Light[]) => {
    for (const l of ls.filter(avail)) {
      const b = el('button', 'bd', '<i></i>'); b.dataset.l = l.id; if (isStrip(l)) b.classList.add('strip');
      b.setAttribute('aria-pressed', 'false'); b.setAttribute('aria-label', `${l.name}, off`); b.title = l.name;
      b.onclick = (e) => { e.stopPropagation(); pickBulb(l.id); };
      box.append(b);
    }
    const na = ls.filter((l) => !avail(l)).length;
    if (na) {
      const o = el('button', 'offn', `+${na} offline`);
      o.onclick = (e) => { e.stopPropagation(); toast(ls.filter((l) => !avail(l)).map((l) => l.name).join(', ') + ': offline'); };
      box.append(o);
    }
  };
  for (const r of rooms) {
    const ls = roomLights(r), av = ls.filter(avail);
    const c = el('div', 'rcard' + (ls.length === 1 ? ' inline' : av.length > 3 ? ' wide' : ''));
    c.dataset.room = r.id;
    c.innerHTML = `<button class="rn" aria-pressed="false"><span class="rn-n"><span class="nm"></span><i class="mring" title="Drifting"></i></span><span class="cnt"></span></button><div class="mtag kick"></div><div class="bds"></div>`;
    c.querySelector('.nm')!.textContent = r.name;
    fillDots(c.querySelector('.bds')!, ls);
    c.onclick = () => toggleRoom(r.id, c); longPress(c, () => openBulbs(r.id));
    grid.append(c);
    // Row: checkbox + name (whole room), chevron (bulb sheet), then the dots under the name (single lights).
    const row = el('div', 'rr', `<button class="rr-main" role="checkbox"><span class="cb">${I.tick}</span><span class="rr-t"><span class="rr-n"><span class="nm"></span><i class="mring" title="Drifting"></i><span class="mtag kick"></span></span><span class="rr-st"></span></span></button><button class="rr-more" aria-label="Pick lights in ${esc(r.name)}">›</button><div class="rr-dots"></div>`);
    row.dataset.room = r.id; row.querySelector('.nm')!.textContent = r.name;
    fillDots(row.querySelector('.rr-dots')!, ls);
    (row.querySelector('.rr-main') as HTMLElement).onclick = () => toggleRoom(r.id, row);
    (row.querySelector('.rr-more') as HTMLElement).onclick = () => openBulbs(r.id);
    list.append(row);
  }
  $$('[data-l]').forEach((d) => delete d.dataset.fi);
}

/** Every bulb dot, strip bar and sheet dot: colour, glow, lit/off/picked. */
export function renderDots() {
  for (const d of $$('[data-l]')) {
    if (d.classList.contains('hdot')) continue;
    const l = light(d.dataset.l!); if (!l) continue;
    if (!d.dataset.fi) { d.dataset.fi = '1'; (d.matches('.bd') ? d.querySelector('i')! : d).insertAdjacentHTML('beforeend', `<span class="fi">${fixSvg(l)}</span>`); if (isStrip(l)) d.classList.add('strip'); }
    const av = avail(l); d.classList.toggle('offl', !av); if (!av) continue;
    const on = shown(l), rgb = rgbL(l), k = canDim(l) ? curB(l) / 100 : 0.7;
    if (isStrip(l)) { const st = stopsOf(l.id); d.style.setProperty('--grad', gradCss(st)); d.classList.toggle('wfx', !!runOf(l.id)); d.style.setProperty('--ink', ink(rgbOf(st[Math.min(1, st.length - 1)]!))); }
    else d.style.setProperty('--ink', ink(rgb));
    d.classList.toggle('lit', on); d.classList.toggle('off', !on); d.classList.toggle('picked', S.sel.has(l.id));
    if (d.matches('.bd')) {
      const pressed = String(S.sel.has(l.id)), label = `${l.name}, ${on ? 'on' : 'off'}`;
      if (d.getAttribute('aria-pressed') !== pressed) d.setAttribute('aria-pressed', pressed);
      if (d.getAttribute('aria-label') !== label) d.setAttribute('aria-label', label);
    }
    d.style.setProperty('--c', css(rgb)); d.style.setProperty('--g', css(rgb, 0.3 + 0.45 * k));
  }
}
const motionOf = (ids: string[]) => { const e = ids.map(runOf).find((x) => !!x); return e ? { drift: e.effect === 'drift', name: H.fxName(e.effect) } : null; };
export function renderRooms() {
  for (const r of visibleRooms()) {
    const ls = roomLights(r), ids = roomIds(r.id), n = ids.filter((i) => S.sel.has(i)).length, part = n > 0 && n < ids.length;
    const c = $(`.rcard[data-room="${CSS.escape(r.id)}"]`), row = $(`.rr[data-room="${CSS.escape(r.id)}"]`); if (!c || !row) continue;
    const ons = ls.filter(shown), m = motionOf(ids);
    c.classList.toggle('sel', n > 0); c.classList.toggle('part', part); c.classList.toggle('dead', !ids.length);
    c.querySelector('.rn')!.setAttribute('aria-pressed', String(n > 0));
    c.querySelector('.cnt')!.textContent = !ids.length ? 'offline' : `${ls.filter(isOn).length}/${ls.length} on`;
    const avg = ons.length ? [0, 1, 2].map((j) => Math.round(ons.reduce((a, l) => a + rgbL(l)[j]!, 0) / ons.length)) : null;
    c.classList.toggle('lit', !!avg); c.style.setProperty('--tint', avg ? css(avg as [number, number, number], 0.55) : 'transparent');
    const tag = m && !m.drift ? m.name : '';
    for (const e of [c, row]) { e.classList.toggle('drifting', !!m?.drift); const t = e.querySelector('.mtag')!; if (t.textContent !== tag) t.textContent = tag; }
    const st = roomStatus(ls.filter((l) => avail(l) && shown(l)).length, ids.length), se = row.querySelector('.rr-st')!;
    if (se.textContent !== st) se.textContent = st;
    row.classList.toggle('dead', !ids.length); row.querySelector('.rr-main')!.setAttribute('aria-checked', part ? 'mixed' : String(n > 0));
    const cb = row.querySelector('.cb')!; cb.classList.toggle('on', n > 0 && !part); cb.classList.toggle('mix', part);
  }
}

/* ---------- bulb sheet: pick single lights in one room ---------- */
let bulbRoom: string | null = null;
const lightLabel = (l: Light) => !avail(l) ? 'Offline' : !isOn(l) ? 'Off' : !canDim(l) ? 'On · on/off only'
  : cname(cur(l), l.mode === 'white' ? l.kelvin : undefined) + ' · ' + curB(l) + '%';
export function openBulbs(rid: string) {
  bulbRoom = rid; const r = roomOf(rid); if (!r) return;
  $('#bulbTitle').textContent = r.name;
  const list = $('#blist'); list.replaceChildren();
  for (const l of roomLights(r)) {
    const row = el('label', 'brow' + (avail(l) ? '' : ' dis'), `<input type="checkbox"><span class="cb">${I.tick}</span><span class="dots"><i class="bdot"></i></span><span class="t"><b></b><span></span></span>`);
    row.querySelector('.bdot')!.setAttribute('data-l', l.id);
    row.querySelector('b')!.textContent = l.name;
    const inp = row.querySelector('input')!; inp.disabled = !avail(l); inp.dataset.id = l.id;
    inp.onchange = () => { if (inp.checked) S.sel.add(l.id); else S.sel.delete(l.id); H.selChanged(); };
    list.append(row);
  }
  renderDots(); renderBulbs(); H.openSheet('#bulbSheet');
}
export function renderBulbs() {
  if (!bulbRoom) return; const r = roomOf(bulbRoom); if (!r) return;
  const ls = roomLights(r), n = roomIds(r.id).filter((i) => S.sel.has(i)).length;
  $('#bulbKick').textContent = `${ls.length} lights · ${n} picked`;
  $$('#blist .brow').forEach((row) => {
    const inp = row.querySelector('input')!, l = L(inp.dataset.id!);
    inp.checked = S.sel.has(l.id); row.querySelector('.t span')!.textContent = lightLabel(l);
  });
}
