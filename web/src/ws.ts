// The websocket to the Huey server (/api/ws, relative so it works under the HA ingress path):
// reconnect with backoff and a small "Reconnecting…" banner; colour changes are coalesced per light into one
// setMany per frame, at most 30 a second.
import { $ } from './dom';
import type { ClientMessage, Light, Room, ServerMessage, SetItem, Snapshot } from './types';

type Handler = (m: ServerMessage) => void;
let ws: WebSocket | null = null;
let handler: Handler = () => {};
let delay = 500, everOpen = false, retry = 0;

export function wsUrl(): string {
  const url = new URL('api/ws', location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

function banner(text: string | null) {
  const b = $('#conn');
  b.hidden = !text;
  if (text) b.textContent = text;
}

export function connect(onMessage: Handler) {
  handler = onMessage;
  open();
}
function open() {
  clearTimeout(retry);
  const s = new WebSocket(wsUrl());
  ws = s;
  s.addEventListener('open', () => { delay = 500; everOpen = true; banner(null); });
  s.addEventListener('message', (ev) => {
    let m: unknown;
    try { m = JSON.parse(String(ev.data)); } catch { return; }
    const msg = fromLegacy(m as { type: string });
    if (msg) handler(msg);
  });
  s.addEventListener('close', () => {
    if (ws !== s) return;
    ws = null;
    banner(everOpen ? 'Reconnecting…' : 'Connecting…');
    retry = window.setTimeout(open, delay + Math.random() * delay * 0.3);
    delay = Math.min(delay * 2, 10000);
  });
}

export function send(m: ClientMessage) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
}

/* ---------- setMany: latest value per light, one message per 34 ms at most (≤ 30/s) ---------- */
const want = new Map<string, SetItem>();
let timer = 0, last = 0;
export function queue(item: SetItem) {
  want.set(item.lightId, { ...want.get(item.lightId), ...item });
  if (timer) return;
  timer = window.setTimeout(flush, Math.max(0, 34 - (performance.now() - last)));
}
function flush() {
  timer = 0;
  if (!want.size) return;
  last = performance.now();
  send({ type: 'setMany', items: [...want.values()] });
  want.clear();
}
/** Drop anything still queued for these lights (e.g. power off right after a drag). */
export function unqueue(ids: string[]) { ids.forEach((id) => want.delete(id)); }

/* ---------- the scaffold server's older `model` message, mapped onto the protocol's snapshot ---------- */
interface OldLight {
  id: string; name: string; areaId: string | null; platform: string; kind: string; available: boolean; on: boolean;
  brightness: number | null; hs: [number, number] | null; kelvin: number | null; colorMode: string | null; members?: string[];
  capabilities: { color: boolean; colorTemp: boolean; brightness: boolean; minKelvin?: number; maxKelvin?: number };
}
interface OldModel { rooms: { id: string; name: string; lights: string[] }[]; lights: OldLight[]; sun: { state: string } | null }
function fromLegacy(m: { type: string }): ServerMessage | null {
  if (m.type !== 'model') return m as ServerMessage;
  const model = (m as unknown as { model: OldModel }).model;
  const rooms: Room[] = model.rooms.map((r, i) => ({ id: r.id, name: r.name, order: i, hidden: false, lightIds: r.lights }));
  const roomOfLight = new Map<string, string>();
  for (const r of model.rooms) for (const id of r.lights) roomOfLight.set(id, r.id);
  const lights: Light[] = model.lights.map((o) => {
    const c = o.capabilities, strip = o.platform === 'wled';
    const l: Light = {
      id: o.id, name: o.name, roomId: roomOfLight.get(o.id) ?? '', driver: strip ? 'wled' : o.platform === 'group' ? 'group' : 'ha-light',
      kind: strip ? 'strip' : !c.brightness && !c.color && !c.colorTemp ? 'onoff' : 'bulb', icon: strip ? 'strip' : '',
      available: o.available, on: o.on, brightness: (o.brightness ?? 0) / 255,
      mode: o.colorMode === 'color_temp' ? 'white' : o.colorMode === 'onoff' ? 'onoff' : 'colour',
      caps: { colour: c.color, white: c.colorTemp, brightness: c.brightness, ...(strip ? { maxStops: 5 } : {}) },
    };
    if (o.hs) l.hs = [o.hs[0], o.hs[1] / 100];
    if (o.kelvin) l.kelvin = o.kelvin;
    if (c.minKelvin) l.minKelvin = c.minKelvin;
    if (c.maxKelvin) l.maxKelvin = c.maxKelvin;
    if (o.members) l.members = o.members;
    return l;
  });
  const snap: Snapshot = { rooms, lights, scenes: [], sources: [], effects: [], sun: model.sun?.state === 'below_horizon' ? 'night' : 'day' };
  return { type: 'snapshot', ...snap };
}
