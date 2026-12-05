// The websocket to the Huey server (/api/ws, relative so it works under the HA ingress path):
// reconnect with backoff and a small "Reconnecting…" banner; colour changes are coalesced per light into one
// setMany per frame, at most 30 a second. The server sends hello + snapshot on every (re)connect.
// Preview mode (setup wizard's tour): messages that would change a light are dropped here, so nothing reaches the
// server; taps see every message either way. request() sends with an id and resolves with the server's `result`.
import { $ } from './dom';
import { onePerEntity } from './state';
import type { ClientMessage, ServerMessage, SetItem } from './types';

type Result = { ok: boolean; error?: string };
const LIGHT_MSGS = new Set(['set', 'setMany', 'power', 'stops', 'effectStart', 'effectStop', 'effectParams', 'scene', 'sceneSave', 'test']);
let preview = false;
const outTaps: ((m: ClientMessage) => void)[] = [];
const inTaps: ((m: ServerMessage) => void)[] = [];
const pending = new Map<string, (r: Result) => void>();
let nextId = 0;
/** Preview on: nothing that changes a light is sent (local predictions only). */
export function setPreview(on: boolean) { preview = on; if (on) want.clear(); }
export const previewing = () => preview;
/** Watch every outgoing message (also the ones preview mode drops). */
export const onSend = (fn: (m: ClientMessage) => void) => { outTaps.push(fn); };
/** Watch every incoming message, after the app has handled it. */
export const onRecv = (fn: (m: ServerMessage) => void) => { inTaps.push(fn); };

type Handler = (m: ServerMessage) => void;
let ws: WebSocket | null = null;
let handler: Handler = () => {};
let delay = 500, everOpen = false, retry = 0, haDown = false;
export const OFFLINE = 'Can’t reach Home Assistant — retrying';
/** Is the link to Huey up? (nothing that changes a light can be sent when it isn't) */
export const online = () => !!ws && ws.readyState === WebSocket.OPEN;
/** The server says whether Home Assistant is reachable: one banner for the whole app, not a toast per light. */
export function haLink(up: boolean) { haDown = !up; banner(haDown ? OFFLINE : null); }
/** Point at the banner again (an action was refused while offline). */
export function nudgeBanner() { const b = $('#conn'); if (b.hidden) return; b.classList.remove('nudge'); void b.offsetWidth; b.classList.add('nudge'); }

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
  s.addEventListener('open', () => { delay = 500; everOpen = true; banner(haDown ? OFFLINE : null); });
  s.addEventListener('message', (ev) => {
    let m: unknown;
    try { m = JSON.parse(String(ev.data)); } catch { return; }
    if (!m || typeof m !== 'object' || typeof (m as { type?: unknown }).type !== 'string') return;
    const msg = m as ServerMessage;
    if (msg.type === 'result' && pending.has(String(msg.id))) { const done = pending.get(String(msg.id))!; pending.delete(String(msg.id)); done(msg); return; }
    handler(msg);
    inTaps.forEach((f) => f(msg));
  });
  s.addEventListener('close', () => {
    if (ws !== s) return;
    ws = null;
    banner(everOpen ? OFFLINE : 'Connecting…');
    retry = window.setTimeout(open, delay + Math.random() * delay * 0.3);
    delay = Math.min(delay * 2, 10000);
  });
}

export function send(m: ClientMessage) {
  outTaps.forEach((f) => f(m));
  if (preview && LIGHT_MSGS.has(m.type)) return;
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
}
/** Send with an id; resolves with the server's result (or ok: false when offline, in preview or after 10 s). */
export function request(m: ClientMessage): Promise<Result> {
  if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.resolve({ ok: false, error: 'Not connected to Huey' });
  if (preview && LIGHT_MSGS.has(m.type)) { outTaps.forEach((f) => f(m)); return Promise.resolve({ ok: false, error: 'Preview: nothing was sent' }); }
  const id = 'r' + ++nextId;
  return new Promise((res) => {
    const t = window.setTimeout(() => { pending.delete(id); res({ ok: false, error: 'No answer from Huey' }); }, 10000);
    pending.set(id, (r) => { clearTimeout(t); res(r); });
    send({ ...m, id });
  });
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
  send({ type: 'setMany', items: onePerEntity([...want.values()]) });
  want.clear();
}
/** Drop anything still queued for these lights (e.g. power off right after a drag). */
export function unqueue(ids: string[]) { ids.forEach((id) => want.delete(id)); }
