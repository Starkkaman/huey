// Shared bits of the settings screens and the setup wizard: sending a settings patch (applied locally at once so
// quick taps don't race, then confirmed by the server's `settings` broadcast), fixture icon keys, the icon picker,
// light descriptions and the drivers status / version from hello.
import { $$, el } from './dom';
import { fixSvg, fixtureOf } from './icons';
import { S, changed } from './state';
import type { Light, Settings } from './types';
import { send } from './ws';

type DriverStatus = { id: string; file: string; ok: boolean; error?: string; lights: string[] };
export const srv = { version: '', drivers: [] as DriverStatus[] };

/** Send a settings patch (the server answers with a `settings` broadcast that every screen applies). */
export const patch = (p: Partial<Settings>) => send({ type: 'settings', patch: p });

/** The eight fixture icons, by the server's keys (docs/PROTOCOL.md). */
export const ICONS: [string, string][] = [
  ['lamp', 'Lamp'], ['floor', 'Floor lamp'], ['ceiling', 'Ceiling'], ['sconce', 'Sconce'],
  ['bedside', 'Bedside'], ['spot', 'Spot'], ['strip', 'Strip'], ['bulb', 'Bulb'],
];
export const iconSvg = (key: string) => fixSvg({ icon: key, name: '' });
export const iconName = (key: string) => ICONS.find((i) => i[0] === key)?.[1] ?? key;
/** The light's icon as a server key (the client draws "lamp" as its table fixture). */
export function iconKey(l: Light): string {
  const f = fixtureOf({ ...l, icon: S.settings.lightIcons?.[l.id] ?? l.icon });
  return f === 'table' ? 'lamp' : f;
}
/** Change one light's icon: shown at once, stored through the server. */
export function setIcon(id: string, key: string) {
  S.settings.lightIcons = { ...S.settings.lightIcons, [id]: key };
  const l = S.lights.get(id); if (l) l.icon = key;
  refreshIcons();
  patch({ lightIcons: { [id]: key } });
}
/** Redraw the fixture drawings on room dots after an icon change. */
export function refreshIcons() {
  $$('[data-l][data-fi]').forEach((d) => { delete d.dataset.fi; d.querySelectorAll('.fi').forEach((f) => f.remove()); });
  changed();
}
/** A row of the eight icons (radio group); pick → onPick(key). */
export function iconRow(l: Light, onPick: (key: string) => void): HTMLElement {
  const row = el('div', 'icrow'); row.setAttribute('role', 'radiogroup'); row.setAttribute('aria-label', `Icon for ${l.name}`);
  const cur = iconKey(l);
  for (const [k, name] of ICONS) {
    const b = el('button', 'icb ico', iconSvg(k)); b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', String(k === cur));
    b.setAttribute('aria-label', name); b.title = name; b.dataset.k = k;
    b.onclick = (e) => { e.stopPropagation(); onPick(k); };
    row.append(b);
  }
  return row;
}

/** Hide or show lights (settings.hiddenLights). */
export function setHidden(ids: string[], hide: boolean) {
  const cur = new Set(S.settings.hiddenLights ?? []);
  ids.forEach((id) => (hide ? cur.add(id) : cur.delete(id)));
  const next = [...cur];
  S.settings.hiddenLights = next; changed();
  patch({ hiddenLights: next });
}

export const isGroup = (l: Light) => !!l.members?.length;
/** "Colour · White · Strip up to 5" */
export function capsText(l: Light): string {
  const c = l.caps, out: string[] = [];
  if (l.kind === 'onoff') out.push('On/off');
  if (c.colour) out.push('Colour');
  if (c.white) out.push('White');
  if (!c.colour && !c.white && c.brightness && l.kind !== 'onoff') out.push('Dimmable');
  if (l.kind === 'strip') out.push(`Strip up to ${c.maxStops ?? 1}`);
  if (isGroup(l)) out.push(`Group of ${l.members!.length}`);
  return out.join(' · ');
}
export const kindText = (l: Light) => (isGroup(l) ? 'Group' : l.kind === 'strip' ? 'Strip' : l.kind === 'onoff' ? 'On/off' : 'Bulb');
export const tags = (l: Light) => (l.kind === 'strip' ? '<span class="tag">Strip</span>' : '') + (isGroup(l) ? '<span class="tag">Group</span>' : '');
export const roomName = (id: string) => S.rooms.find((r) => r.id === id)?.name ?? 'Other';
/** Rooms in the order the server shows them (settings.roomOrder first, then the rest). */
export function orderedRooms() {
  return [...S.rooms].sort((a, b) => a.order - b.order);
}
