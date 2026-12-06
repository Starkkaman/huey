/* Sheets (bottom sheets on phones, centred or side panels on tablets), the ⋯ menu, and the Scenes block
   (HA scenes from the server + "Save the house as a scene"). */
import { css } from './colour';
import { $, $$, el, toast } from './dom';
import { I } from './icons';
import { sceneName, uniqueName, type Lit } from './scene-name';
import { S, avail, canDim, cur, curB, isStrip, rgbL, shown, stopsOf } from './state';
import { send } from './ws';

let sheetOn: HTMLElement | null = null;
let isTab = () => false;
const panel = (id: string) => isTab() && id === '#fxSheet'; // on tablets Effects is a side panel: no scrim, the wheel stays live
export const openSheetId = () => (sheetOn ? '#' + sheetOn.id : null);

export function openSheet(id: string) {
  closeMenu();
  sheetOn?.classList.remove('open');
  sheetOn = $(id); sheetOn.classList.add('open');
  $('#scrim').classList.toggle('on', !panel(id));
  sheetOn.querySelector('.sh-body')!.scrollTop = 0;
  $('#fxK').setAttribute('aria-expanded', String(id === '#fxSheet'));
}
export function closeSheet() {
  if (!sheetOn) return;
  sheetOn.classList.remove('open'); sheetOn = null;
  $('#scrim').classList.remove('on'); $('#fxK').setAttribute('aria-expanded', 'false');
}
export const closeMenu = () => { $('#menu').classList.remove('open'); $('#dotsB').setAttribute('aria-expanded', 'false'); };
export function relayoutSheets() {
  if (sheetOn === $('#scenesSheet') && isTab()) closeSheet();
  if (sheetOn) $('#scrim').classList.toggle('on', !panel('#' + sheetOn.id));
}

export function initSheets(opts: { isTab(): boolean; renderFx(): void }) {
  isTab = opts.isTab;
  $('#dotsB').innerHTML = I.dots; $$('.sh-x').forEach((b) => (b.innerHTML = I.close));
  $('#scrim').onclick = closeSheet; $$('.sh-x').forEach((b) => (b.onclick = closeSheet));
  addEventListener('keydown', (e) => { if (e.key === 'Escape' && $('#nPop').hidden) { closeSheet(); closeMenu(); } });
  $('#scenesK').onclick = () => {
    if (isTab()) { closeSheet(); const c = $('#scenesCard'); c.scrollIntoView({ block: 'nearest' }); c.classList.remove('flash'); void c.offsetWidth; c.classList.add('flash'); return; }
    openSheet('#scenesSheet');
  };
  $('#fxK').onclick = () => { if (sheetOn === $('#fxSheet')) { closeSheet(); return; } opts.renderFx(); openSheet('#fxSheet'); };
  $('#dotsB').onclick = (e) => { e.stopPropagation(); const o = $('#menu').classList.toggle('open'); $('#dotsB').setAttribute('aria-expanded', String(o)); };
  document.addEventListener('click', (e) => { if (!$('#menu').contains(e.target as Node)) closeMenu(); });
  $('#bDone').onclick = closeSheet;
  // save the house as a scene
  $('#saveB').onclick = () => {
    const ls = [...S.lights.values()];
    ($('#recN') as HTMLInputElement).value = defaultName();
    $('#recK').textContent = `${ls.filter(avail).length} online lights · ${ls.filter((l) => avail(l) && l.on).length} on`;
    $('#recSnap').innerHTML = ls.filter((l) => avail(l) && shown(l)).map((l) => `<i style="--c:${css(rgbL(l))};--g:${css(rgbL(l), 0.5)}"></i>`).join('');
    openSheet('#saveSheet');
  };
  $('#recNo').onclick = closeSheet;
  $('#recGo').onclick = () => {
    // never the name (= HA scene id) of an existing scene: saving it would overwrite that scene
    const name = uniqueName(($('#recN') as HTMLInputElement).value.trim() || defaultName(), takenNames());
    send({ type: 'sceneSave', name }); closeSheet(); toast(`Saving "${name}" as a scene`);
  };
}
const takenNames = () => S.scenes.flatMap((s) => [s.name, s.id]);
/** The colours lit now (what the scene will hold: lights, not groups), weighted by brightness; strips per stop. */
function litColours(): Lit[] {
  const out: Lit[] = [];
  for (const l of S.lights.values()) {
    if (!avail(l) || !shown(l) || l.members) continue;
    const w = canDim(l) ? curB(l) / 100 : 0.7;
    if (!canDim(l)) { out.push({ c: { k: 2600 }, kelvin: 2600, w }); continue; }
    if (isStrip(l)) { const st = stopsOf(l.id); for (const c of st) out.push({ c, w: w / st.length }); continue; }
    out.push({ c: cur(l), kelvin: l.mode === 'white' ? l.kelvin : undefined, w });
  }
  return out;
}
/** Default name: the one or two dominant colours ("Gold + Teal"), numbered if a scene has it already. */
const defaultName = () => uniqueName(sceneName(litColours()), takenNames());

let scSig = '';
export function renderScenes() {
  const s = JSON.stringify(S.scenes); if (s === scSig) return; scSig = s;
  const grid = $('#scnGrid'); grid.replaceChildren();
  $('#scnHint').textContent = S.scenes.length ? String(S.scenes.length) : 'none yet';
  for (const sc of S.scenes) {
    const b = el('button', 'scn', `<span class="dd">${sc.colours.slice(0, 4).map(() => '<i></i>').join('')}</span><span></span>`);
    b.querySelectorAll<HTMLElement>('.dd i').forEach((i, k) => i.style.setProperty('--c', sc.colours[k]!));
    b.lastChild!.textContent = sc.name;
    b.onclick = () => { $$('.scn').forEach((x) => x.classList.toggle('run', x === b)); send({ type: 'scene', sceneId: sc.id }); toast(sc.name + ': scene on'); };
    grid.append(b);
  }
}
