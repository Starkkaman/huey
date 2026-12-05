// The Settings sheet (⋯ → Settings; a right-hand panel on tablets): Appearance, Rooms (order, hide), Lights (driver,
// kind, caps, icon, hide, Test), Drivers (status, reload, guide), Speed (per-driver rate limits), Setup, About.
// Every change is a `settings { patch }`; the sheet redraws from the server's `settings` broadcast and snapshots.
import { $, el, esc, toast } from './dom';
import { S, changed } from './state';
import { capsText, iconKey, iconName, iconRow, iconSvg, kindText, orderedRooms, patch, roomName, setHidden, setIcon, srv } from './settings-common';
import type { Light } from './types';
import { request } from './ws';

const REPO = 'https://github.com/Starkkaman/huey';
const SPEED_MIN = 50, SPEED_MAX = 2000;
const speedDefault = (driver: string) => (driver === 'wled' ? 100 : 400);
let hooks: { runSetup(): void; flip(k: 'glow' | 'icons'): void; theme(t: string): void } | null = null;
let openPick: string | null = null; // light whose icon row is open
let dragging = false;

const sw = (id: string, label: string, sub: string) =>
  `<button class="mo slim" id="${id}" role="switch" aria-checked="false"><span class="tx"><b>${label}</b><span class="sub">${sub}</span></span><span class="sw"></span></button>`;

export function buildSettingsSheet(h: NonNullable<typeof hooks>) {
  hooks = h;
  const sh = el('section', 'sheet set');
  sh.id = 'setSheet'; sh.setAttribute('role', 'dialog'); sh.setAttribute('aria-label', 'Settings');
  sh.innerHTML = `<div class="sh-grab"></div>
  <div class="sh-hd"><div class="t"><div class="kick">Huey</div><h2>Settings</h2></div><button class="iconb ico sh-x" aria-label="Close"></button></div>
  <div class="sh-body">
    <section class="ss"><h3 class="kick">Appearance</h3>
      <div class="seg sm" id="sTheme" role="group" aria-label="Theme"><button data-t="auto">Auto</button><button data-t="day">Day</button><button data-t="night">Night</button></div>
      <p class="ss-note" id="sThemeN"></p>
      ${sw('sGlow', 'Glow', 'Soft light round pucks, lights and lit rooms')}
      ${sw('sIcons', 'Light icons', 'A small fixture drawing on every light dot and puck')}
    </section>
    <section class="ss"><h3 class="kick">Rooms</h3><p class="ss-note">Drag the handle or use the arrows to reorder. Hidden rooms leave the main screen.</p><div class="srooms" id="sRooms"></div></section>
    <section class="ss"><h3 class="kick">Lights</h3><p class="ss-note">Test blinks a light once, so you can find it.</p><div id="sLights"></div></section>
    <section class="ss"><h3 class="kick">Drivers</h3><p class="ss-note">Drivers teach Huey lights Home Assistant can't drive fully, like pixel strips. They live in the add-on's <span class="mono">drivers</span> folder.</p>
      <div id="sDrivers"></div>
      <div class="ss-keys"><button class="key" id="sReload">Reload drivers</button><a class="key" href="${REPO}/blob/main/docs/DRIVERS.md" target="_blank" rel="noopener">Drivers guide</a></div></section>
    <section class="ss"><h3 class="kick">Speed</h3><p class="ss-note">The shortest gap between two commands to one light, per driver. Slower is kinder to Zigbee and Wi-Fi lights.</p><div id="sSpeed"></div></section>
    <section class="ss"><h3 class="kick">Setup</h3><button class="key" id="sSetup">Run setup again</button></section>
    <section class="ss"><h3 class="kick">About</h3><p class="ss-about">Huey <span id="sVer"></span> · every light in your home on one colour wheel.</p>
      <div class="ss-keys"><a class="key" href="${REPO}" target="_blank" rel="noopener">Source on GitHub</a><a class="key" href="${REPO}/blob/main/LICENSE" target="_blank" rel="noopener">MIT licence</a></div></section>
  </div>`;
  document.body.append(sh);
  sh.querySelectorAll<HTMLElement>('#sTheme button').forEach((b) => (b.onclick = () => h.theme(b.dataset.t!)));
  $('#sGlow').onclick = () => h.flip('glow');
  $('#sIcons').onclick = () => h.flip('icons');
  $('#sSetup').onclick = () => h.runSetup();
  $('#sReload').onclick = async () => {
    const b = $<HTMLButtonElement>('#sReload'); b.disabled = true; b.textContent = 'Reloading…';
    const r = await request({ type: 'driversReload' });
    b.disabled = false; b.textContent = 'Reload drivers';
    toast(r.ok ? `Drivers reloaded: ${srv.drivers.length} found` : r.error ?? 'Reload failed', r.ok ? 'info' : 'error');
  };
}

let sig = '';
/** Redraw what changed (cheap to call on every settings broadcast or snapshot). */
export function renderSettingsSheet() {
  if (!hooks || dragging) return;
  const st = S.settings;
  $('#sVer').textContent = srv.version ? 'v' + srv.version : '';
  $('#sGlow').setAttribute('aria-checked', String(st.glow !== false));
  $('#sIcons').setAttribute('aria-checked', String(!!st.icons));
  const pref = st.theme ?? 'auto';
  $('#sTheme').querySelectorAll<HTMLElement>('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.t === pref)));
  $('#sThemeN').textContent = pref === 'auto' ? `Auto follows the sun at home: ${S.sun === 'night' ? 'night now' : S.sun === 'day' ? 'day now' : 'waiting for the house'}.` : '';
  const s = JSON.stringify([S.rooms, [...S.lights.values()].map((l) => [l.id, l.name, l.roomId, l.driver, l.kind, l.caps, l.available, l.members]),
    st.hiddenLights, st.hiddenRooms, st.lightIcons, st.rateLimits, srv.drivers, openPick]);
  if (s === sig) return; sig = s;
  renderRooms(); renderLights(); renderDrivers(); renderSpeed();
}

/* ---------- Rooms: order + hide ---------- */
function sendOrder(ids: string[]) {
  S.rooms.forEach((r) => { r.order = ids.indexOf(r.id); }); S.settings.roomOrder = ids;
  sig = ''; renderSettingsSheet(); changed();
  patch({ roomOrder: ids });
}
function renderRooms() {
  const box = $('#sRooms'); box.replaceChildren();
  const rooms = orderedRooms(), ids = rooms.map((r) => r.id), hiddenR = S.settings.hiddenRooms ?? [];
  rooms.forEach((r, i) => {
    const hid = hiddenR.includes(r.id);
    const row = el('div', 'sroom' + (hid ? ' hid' : ''), `<button class="iconb grip" aria-label="Drag to reorder ${esc(r.name)}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 8h14M5 12h14M5 16h14"/></svg></button>
      <span class="nm"></span><button class="iconb ico up" aria-label="Move ${esc(r.name)} up"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6"/></svg></button><button class="iconb ico dn" aria-label="Move ${esc(r.name)} down"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M6 13l6 6 6-6"/></svg></button>
      <button class="swb" role="switch" aria-checked="${hid}" aria-label="Hide ${esc(r.name)}"><span class="swl">Hide</span><span class="sw"></span></button>`);
    row.dataset.room = r.id; row.querySelector('.nm')!.textContent = r.name;
    const up = row.querySelector<HTMLButtonElement>('.up')!, dn = row.querySelector<HTMLButtonElement>('.dn')!;
    up.disabled = i === 0; dn.disabled = i === rooms.length - 1;
    const move = (d: number) => { const n = [...ids]; n.splice(i, 1); n.splice(i + d, 0, r.id); sendOrder(n); };
    up.onclick = () => move(-1); dn.onclick = () => move(1);
    row.querySelector<HTMLElement>('.swb')!.onclick = () => {
      const next = hid ? hiddenR.filter((x) => x !== r.id) : [...hiddenR, r.id];
      S.settings.hiddenRooms = next; patch({ hiddenRooms: next }); renderSettingsSheet();
    };
    grip(row.querySelector<HTMLElement>('.grip')!, row, box);
    box.append(row);
  });
}
/** Drag a room row by its handle; drop → roomOrder. */
function grip(h: HTMLElement, row: HTMLElement, box: HTMLElement) {
  let y0 = 0, mids: number[] = [], from = 0, to = 0, pid = -1;
  h.addEventListener('pointerdown', (e) => {
    if (e.button > 0) return; e.preventDefault();
    const rows = [...box.children] as HTMLElement[];
    from = to = rows.indexOf(row); y0 = e.clientY; pid = e.pointerId; dragging = true;
    mids = rows.map((r) => { const b = r.getBoundingClientRect(); return b.top + b.height / 2; });
    try { h.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
    row.classList.add('drag');
  });
  h.addEventListener('pointermove', (e) => {
    if (e.pointerId !== pid) return;
    const dy = e.clientY - y0, me = mids[from]! + dy;
    row.style.transform = `translateY(${dy}px)`;
    to = mids.filter((m, i) => i !== from && m < me).length;
    const rows = [...box.children] as HTMLElement[], hgt = row.offsetHeight;
    rows.forEach((r, i) => { if (r === row) return; const shift = i > from && i <= to ? -hgt : i < from && i >= to ? hgt : 0; r.style.transform = shift ? `translateY(${shift}px)` : ''; });
  });
  const end = (e: PointerEvent) => {
    if (e.pointerId !== pid) return; pid = -1; dragging = false;
    [...box.children].forEach((r) => ((r as HTMLElement).style.transform = '')); row.classList.remove('drag');
    if (to === from) return;
    const ids = ([...box.children] as HTMLElement[]).map((r) => r.dataset.room!);
    const [m] = ids.splice(from, 1); ids.splice(to, 0, m!); sendOrder(ids);
  };
  h.addEventListener('pointerup', end); h.addEventListener('pointercancel', end);
}

/* ---------- Lights ---------- */
function renderLights() {
  const box = $('#sLights'); box.replaceChildren();
  const hiddenL = new Set(S.settings.hiddenLights ?? []);
  const rank = new Map(orderedRooms().map((r, i) => [r.id, i]));
  const ls = [...S.lights.values()].sort((a, b) => (rank.get(a.roomId) ?? 99) - (rank.get(b.roomId) ?? 99) || a.name.localeCompare(b.name));
  for (const l of ls) box.append(lightRow(l, hiddenL.has(l.id)));
}
function lightRow(l: Light, hid: boolean) {
  const k = iconKey(l);
  const row = el('div', 'slt' + (hid ? ' hid' : ''), `<div class="slt-t"><b></b><span class="m1"></span><span class="m2"></span></div>
    <div class="slt-c"><button class="iconb ico icn" aria-expanded="${openPick === l.id}" aria-label="Icon for ${esc(l.name)}: ${esc(iconName(k))}. Change">${iconSvg(k)}</button>
    <button class="key tst">Test</button>
    <button class="swb" role="switch" aria-checked="${hid}" aria-label="Hide ${esc(l.name)}"><span class="swl">Hide</span><span class="sw"></span></button></div>`);
  row.dataset.id = l.id; // not data-l: that marks bulb dots
  row.querySelector('b')!.textContent = l.name + (l.available ? '' : ' (offline)');
  row.querySelector('.m1')!.textContent = `${roomName(l.roomId)} · ${l.driver} · ${kindText(l)}`;
  row.querySelector('.m2')!.textContent = capsText(l);
  row.querySelector<HTMLElement>('.icn')!.onclick = () => { openPick = openPick === l.id ? null : l.id; renderSettingsSheet(); };
  row.querySelector<HTMLElement>('.swb')!.onclick = () => { setHidden([l.id], !hid); renderSettingsSheet(); };
  const tb = row.querySelector<HTMLButtonElement>('.tst')!;
  tb.disabled = !l.available;
  tb.onclick = async () => {
    tb.disabled = true;
    const r = await request({ type: 'test', lightId: l.id });
    tb.disabled = !l.available;
    toast(r.ok ? `${l.name}: blinked` : `${l.name}: ${r.error ?? 'test failed'}`, r.ok ? 'info' : 'error');
  };
  if (openPick === l.id) row.append(iconRow(l, (key) => { openPick = null; setIcon(l.id, key); renderSettingsSheet(); }));
  return row;
}

/* ---------- Drivers ---------- */
function renderDrivers() {
  const box = $('#sDrivers'); box.replaceChildren();
  if (!srv.drivers.length) { box.append(el('p', 'ss-empty', 'No user drivers loaded. Built-in drivers handle every Home Assistant light.')); return; }
  for (const d of srv.drivers) {
    const names = d.lights.map((id) => S.lights.get(id)?.name ?? id);
    const row = el('div', 'sdrv' + (d.ok && !d.error ? '' : ' err'), `<div class="slt-t"><b></b><span class="m1"></span><span class="m2"></span></div><span class="st kick"></span>`);
    row.querySelector('b')!.textContent = d.file;
    row.querySelector('.m1')!.textContent = d.error ? d.error : d.ok ? 'Loaded' : 'Not loaded';
    row.querySelector('.m2')!.textContent = names.length ? `${names.length} light${names.length > 1 ? 's' : ''}: ${names.join(', ')}` : 'No lights matched';
    row.querySelector('.st')!.textContent = d.ok && !d.error ? 'OK' : 'Error';
    box.append(row);
  }
}

/* ---------- Speed: per-driver rate limits ---------- */
function renderSpeed() {
  const box = $('#sSpeed'); box.replaceChildren();
  const drivers = [...new Set([...S.lights.values()].map((l) => l.driver))].sort();
  const set = S.settings.rateLimits?.drivers ?? {};
  for (const d of drivers) {
    const v = set[d], val = v ?? speedDefault(d), n = [...S.lights.values()].filter((l) => l.driver === d).length;
    const row = el('div', 'sspd', `<label class="sl"><span class="lblrow"><span class="kick"></span><span class="v"></span></span><input type="range" class="rng" min="${SPEED_MIN}" max="${SPEED_MAX}" step="50"></label><button class="key rst">Reset</button>`);
    row.querySelector('.kick')!.textContent = `${d} · ${n} light${n > 1 ? 's' : ''}`;
    const r = row.querySelector<HTMLInputElement>('input')!, out = row.querySelector('.v')!, rst = row.querySelector<HTMLButtonElement>('.rst')!;
    r.setAttribute('aria-label', `Shortest gap for ${d} lights`);
    const show = (x: number, def: boolean) => { out.textContent = `${x} ms${def ? ' (default)' : ''}`; r.style.setProperty('--p', ((x - SPEED_MIN) / (SPEED_MAX - SPEED_MIN)) * 100 + '%'); };
    r.value = String(val); show(val, v == null); rst.disabled = v == null;
    r.oninput = () => show(+r.value, false);
    r.onchange = () => patch({ rateLimits: { drivers: { [d]: +r.value }, lights: {} } });
    rst.onclick = () => patch({ rateLimits: { drivers: { [d]: null as unknown as number }, lights: {} } });
    box.append(row);
  }
}
