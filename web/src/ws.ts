// The websocket to the Huey server (/api/ws, relative so it works under the HA ingress path):
// reconnect with backoff and a small "Reconnecting…" banner; colour changes are coalesced per light into one
// setMany per frame, at most 30 a second. The server sends hello + snapshot on every (re)connect.
import { $ } from './dom';
import type { ClientMessage, ServerMessage, SetItem } from './types';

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
    if (m && typeof m === 'object' && typeof (m as { type?: unknown }).type === 'string') handler(m as ServerMessage);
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
