// Placeholder client: connects to the Huey server and lists rooms and lights.
import type { Light, Model, ServerMessage } from './types';

const statusEl = document.querySelector<HTMLElement>('#status')!;
const roomsEl = document.querySelector<HTMLElement>('#rooms')!;

function wsUrl(): string {
  // Relative to the page so it works under the HA ingress path.
  const url = new URL('api/ws', location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

function swatch(l: Light): string {
  if (!l.available) return 'transparent';
  if (!l.on) return '#555';
  if (l.hs) return `hsl(${l.hs[0]} ${l.hs[1]}% 55%)`;
  if (l.kelvin) return l.kelvin < 3500 ? '#ffd9a0' : '#f4f1ff';
  return '#ffe9b0';
}

function render(model: Model) {
  const byId = new Map(model.lights.map((l) => [l.id, l]));
  roomsEl.replaceChildren(
    ...model.rooms.map((room) => {
      const section = document.createElement('section');
      section.className = 'room';
      section.dataset.room = room.id;
      const h = document.createElement('h2');
      h.textContent = room.name;
      const ul = document.createElement('ul');
      for (const id of room.lights) {
        const l = byId.get(id);
        if (!l) continue;
        const li = document.createElement('li');
        li.dataset.light = l.id;
        const dot = document.createElement('span');
        dot.className = 'dot';
        dot.style.background = swatch(l);
        const name = document.createElement('span');
        name.textContent = l.name;
        const meta = document.createElement('span');
        meta.className = 'meta';
        meta.textContent = !l.available ? 'unavailable' : `${l.kind}${l.on ? ' · on' : ' · off'}`;
        li.append(dot, name, meta);
        ul.append(li);
      }
      section.append(h, ul);
      return section;
    }),
  );
  statusEl.textContent = `${model.lights.length} lights in ${model.rooms.length} rooms`;
}

function connect(delay = 1000) {
  const ws = new WebSocket(wsUrl());
  ws.addEventListener('open', () => {
    statusEl.textContent = 'Connected, waiting for Home Assistant…';
  });
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data)) as ServerMessage;
    if (msg.type === 'model') render(msg.model);
    if (msg.type === 'model' && msg.model.sun) {
      document.documentElement.dataset.mode = msg.model.sun.state === 'below_horizon' ? 'night' : 'day';
    }
  });
  ws.addEventListener('close', () => {
    statusEl.textContent = 'Disconnected, retrying…';
    setTimeout(() => connect(Math.min(delay * 2, 15000)), delay);
  });
}

connect();
