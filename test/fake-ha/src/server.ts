// Fake Home Assistant websocket API (subset used by Huey) backed by the Demo House fixture.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { buildDemoHouse, DEMO_SPEAKER, makeState, type DemoHouse, type HaState } from './fixture.js';
import { DEMO_BANDS, makePicture, type Band, type PictureFormat } from './picture.js';
import { startFakeWled, type FakeWled } from './wled.js';

export interface FakeHaOptions {
  port?: number;
  wledPort?: number;
  host?: string;
  /** Token the client must send in the auth message. */
  token: string;
  /** Add the ESPHome "Demo Pixels" strip (see buildDemoHouse). */
  pixels?: boolean;
  /** Add colour sources: a palette sensor and a media player with artwork (see buildDemoHouse). */
  sources?: boolean;
  /** Start the fake WLED strip on a 3-colour Color Gradient instead of a solid colour (FakeWledOptions.gradient). */
  wledGradient?: boolean;
}

export interface ServiceCall {
  domain: string;
  service: string;
  service_data: Record<string, unknown>;
  target: Record<string, unknown>;
}

export interface FakeHa {
  port: number;
  /** ws://host:port/api/websocket */
  url: string;
  house: DemoHouse;
  wled: FakeWled;
  calls: ServiceCall[];
  /** Test hook: return an error message to make a service call fail (the call is still recorded). */
  failService: ((call: ServiceCall) => string | null) | null;
  getState(entityId: string): HaState | undefined;
  setState(entityId: string, state: string, attributes?: Record<string, unknown>): void;
  /** New artwork for a media player: served at /api/media_player_proxy/<id>, entity_picture gets a new cache key. */
  setPicture(entityId: string, bands: Band[], format?: PictureFormat): void;
  /** Artwork requests served (by the proxy path, without query). */
  pictureRequests: string[];
  /** Test hook: drop every websocket client (as if HA restarted); clients may reconnect. */
  dropClients(): void;
  close(): Promise<void>;
}

interface Client {
  ws: WebSocket;
  authed: boolean;
  /** subscription id → event_type filter (undefined = all) */
  subs: Map<number, string | undefined>;
}

const HA_VERSION = '2026.1.0';

function hsToRgb(h: number, s: number): [number, number, number] {
  const sat = s / 100;
  const f = (n: number) => {
    const k = (n + h / 60) % 6;
    return Math.round(255 * (1 - sat * Math.max(0, Math.min(k, 4 - k, 1))));
  };
  return [f(5), f(3), f(1)];
}

function asList(v: unknown): string[] {
  if (typeof v === 'string') return [v];
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string');
  return [];
}

export async function startFakeHa(opts: FakeHaOptions): Promise<FakeHa> {
  const bindHost = opts.host ?? '127.0.0.1';
  const wled = await startFakeWled({ port: opts.wledPort ?? 0, host: bindHost, gradient: opts.wledGradient ?? false });
  const house = buildDemoHouse({ wledHost: wled.host, pixels: opts.pixels ?? false, sources: opts.sources ?? false });
  const pictures = new Map<string, { type: string; body: Buffer }>();
  const pictureRequests: string[] = [];
  let pictureCounter = 1;
  if (opts.sources) pictures.set(DEMO_SPEAKER, { type: 'image/png', body: makePicture(DEMO_BANDS, 'png') });
  const states = new Map(house.states.map((s) => [s.entity_id, s]));
  const clients = new Set<Client>();
  const calls: ServiceCall[] = [];
  let ctxCounter = 0;
  // Filled in once the server listens; handlers only read it later.
  const fake = { failService: null } as FakeHa;

  const broadcastStateChanged = (oldState: HaState | null, newState: HaState) => {
    const event = {
      event_type: 'state_changed',
      data: { entity_id: newState.entity_id, old_state: oldState, new_state: newState },
      origin: 'LOCAL',
      time_fired: new Date().toISOString(),
      context: newState.context,
    };
    for (const c of clients) {
      for (const [id, type] of c.subs) {
        if (type === undefined || type === 'state_changed') c.ws.send(JSON.stringify({ id, type: 'event', event }));
      }
    }
  };

  const setState = (entityId: string, state: string, attributes?: Record<string, unknown>) => {
    const old = states.get(entityId) ?? null;
    const now = new Date().toISOString();
    const next = makeState(entityId, state, attributes ?? old?.attributes ?? {});
    next.last_updated = now;
    next.last_changed = old && old.state === state ? old.last_changed : now;
    next.context = { id: `ctx_${++ctxCounter}`, parent_id: null, user_id: null };
    states.set(entityId, next);
    broadcastStateChanged(old, next);
  };

  const lightOn = (entityId: string, data: Record<string, unknown>) => {
    const cur = states.get(entityId);
    if (!cur || cur.state === 'unavailable') return;
    const attrs = { ...cur.attributes };
    const modes = asList(attrs.supported_color_modes);
    const colorMode = modes.find((m) => m === 'hs' || m === 'xy' || m === 'rgb');
    if (modes.includes('onoff')) {
      setState(entityId, 'on', { ...attrs, color_mode: 'onoff' });
      return;
    }
    let brightness = typeof attrs.brightness === 'number' ? attrs.brightness : 255;
    if (typeof data.brightness === 'number') brightness = data.brightness;
    if (typeof data.brightness_pct === 'number') brightness = Math.round((data.brightness_pct / 100) * 255);
    attrs.brightness = brightness;
    attrs.color_mode = attrs.color_mode ?? colorMode ?? modes[0] ?? 'brightness';
    const hs = Array.isArray(data.hs_color) ? (data.hs_color as [number, number]) : undefined;
    const rgb = Array.isArray(data.rgb_color) ? (data.rgb_color as [number, number, number]) : undefined;
    if ((hs || rgb) && colorMode) {
      attrs.color_mode = colorMode;
      if (hs) {
        attrs.hs_color = hs;
        attrs.rgb_color = hsToRgb(hs[0], hs[1]);
      } else if (rgb) {
        attrs.rgb_color = rgb;
      }
      delete attrs.color_temp_kelvin;
    } else if (typeof data.color_temp_kelvin === 'number' && modes.includes('color_temp')) {
      attrs.color_mode = 'color_temp';
      attrs.color_temp_kelvin = data.color_temp_kelvin;
    }
    if (typeof data.effect === 'string') attrs.effect = data.effect;
    setState(entityId, 'on', attrs);
  };

  const lightOff = (entityId: string) => {
    const cur = states.get(entityId);
    if (!cur || cur.state === 'unavailable') return;
    setState(entityId, 'off', { ...cur.attributes, color_mode: null, brightness: null });
  };

  const expandGroups = (ids: string[]): string[] => {
    const out: string[] = [];
    for (const id of ids) {
      out.push(id);
      const members = states.get(id)?.attributes.entity_id;
      if (id.startsWith('light.') && Array.isArray(members)) out.push(...asList(members));
    }
    return [...new Set(out)];
  };

  const handleService = (call: ServiceCall): string | null => {
    const { domain, service, service_data: data, target } = call;
    const ids = asList(target.entity_id ?? data.entity_id);
    if (domain === 'light' && (service === 'turn_on' || service === 'turn_off' || service === 'toggle')) {
      for (const id of expandGroups(ids)) {
        if (!states.has(id)) continue;
        const on = service === 'turn_on' || (service === 'toggle' && states.get(id)?.state !== 'on');
        if (on) lightOn(id, data);
        else lightOff(id);
      }
      return null;
    }
    if (domain === 'scene' && service === 'create') {
      const sceneId = typeof data.scene_id === 'string' ? data.scene_id : '';
      if (!/^[a-z0-9_]+$/.test(sceneId)) return 'Invalid scene_id';
      const snap: DemoHouse['scenes'][string] = {};
      for (const id of asList(data.snapshot_entities)) {
        const cur = states.get(id);
        if (!cur || !id.startsWith('light.')) continue;
        const a = cur.attributes;
        snap[id] =
          cur.state === 'on'
            ? {
                state: 'on',
                attributes: {
                  ...(typeof a.brightness === 'number' ? { brightness: a.brightness } : {}),
                  ...(a.color_mode === 'color_temp' ? { color_temp_kelvin: a.color_temp_kelvin } : Array.isArray(a.hs_color) ? { hs_color: a.hs_color } : {}),
                },
              }
            : { state: 'off' };
      }
      const entityId = `scene.${sceneId}`;
      house.scenes[entityId] = snap;
      setState(entityId, 'unknown', { friendly_name: sceneId, entity_id: Object.keys(snap) });
      return null;
    }
    if (domain === 'scene' && service === 'turn_on') {
      for (const sceneId of ids) {
        const scene = house.scenes[sceneId];
        if (!scene) return `Scene ${sceneId} not found`;
        for (const [id, target] of Object.entries(scene)) {
          if (target.state === 'on') lightOn(id, target.attributes ?? {});
          else lightOff(id);
        }
        const cur = states.get(sceneId);
        if (cur) setState(sceneId, new Date().toISOString(), cur.attributes);
      }
      return null;
    }
    // Recorded in `calls`; nothing else happens (no broker, no device behind them).
    if (domain === 'media_player' && ['media_play', 'media_pause', 'media_play_pause', 'media_stop'].includes(service)) {
      for (const id of ids) {
        const cur = states.get(id);
        if (!cur) continue;
        const next = service === 'media_play' ? 'playing' : service === 'media_pause' ? 'paused' : service === 'media_stop' ? 'idle' : cur.state === 'playing' ? 'paused' : 'playing';
        setState(id, next, cur.attributes);
      }
      return null;
    }
    if (domain === 'mqtt' && service === 'publish') return typeof data.topic === 'string' && data.topic ? null : 'topic is required';
    if (domain === 'esphome' && states.has('light.demo_pixels') && service.startsWith('demo_pixels_')) return null;
    return `Service ${domain}.${service} not found`;
  };

  // Keep the HA strip entity in step with direct WLED API writes, like the real integration would.
  wled.onChange = (w) => {
    const cur = states.get('light.tv_strip');
    if (!cur) return;
    const col = w.seg[0]?.col[0];
    setState('light.tv_strip', w.on ? 'on' : 'off', {
      ...cur.attributes,
      brightness: w.on ? w.bri : null,
      color_mode: w.on ? 'rgb' : null,
      ...(col ? { rgb_color: col.slice(0, 3) } : {}),
    });
  };

  const handleMessage = (c: Client, msg: Record<string, unknown>) => {
    const send = (obj: unknown) => c.ws.send(JSON.stringify(obj));
    if (!c.authed) {
      if (msg.type === 'auth' && msg.access_token === opts.token) {
        c.authed = true;
        send({ type: 'auth_ok', ha_version: HA_VERSION });
      } else {
        send({ type: 'auth_invalid', message: 'Invalid access token or password' });
        c.ws.close();
      }
      return;
    }
    const id = msg.id as number;
    const ok = (result: unknown) => send({ id, type: 'result', success: true, result });
    const fail = (code: string, message: string) => send({ id, type: 'result', success: false, error: { code, message } });
    switch (msg.type) {
      case 'ping':
        return send({ id, type: 'pong' });
      case 'get_states':
        return ok([...states.values()]);
      case 'get_config':
        return ok({ location_name: 'Demo House', version: HA_VERSION, unit_system: { temperature: '°C' }, time_zone: 'UTC' });
      case 'subscribe_events':
        c.subs.set(id, typeof msg.event_type === 'string' ? msg.event_type : undefined);
        return ok(null);
      case 'unsubscribe_events':
        c.subs.delete(msg.subscription as number);
        return ok(null);
      case 'config/area_registry/list':
        return ok(house.areas);
      case 'config/device_registry/list':
        return ok(house.devices);
      case 'config/entity_registry/list':
        return ok(house.entities);
      case 'config_entries/get': {
        const domain = typeof msg.domain === 'string' ? msg.domain : undefined;
        return ok(house.configEntries.filter((e) => !domain || e.domain === domain));
      }
      case 'call_service': {
        const call: ServiceCall = {
          domain: String(msg.domain),
          service: String(msg.service),
          service_data: (msg.service_data as Record<string, unknown>) ?? {},
          target: (msg.target as Record<string, unknown>) ?? {},
        };
        calls.push(call);
        const err = fake.failService?.(call) ?? handleService(call);
        if (err) return fail('not_found', err);
        return ok({ context: { id: `ctx_call_${calls.length}`, parent_id: null, user_id: null } });
      }
      default:
        return fail('unknown_command', `Unknown command: ${String(msg.type)}`);
    }
  };

  // HTTP API subset: artwork through the media player proxy, with the same token as the websocket.
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const m = /^\/api\/media_player_proxy\/([a-z0-9_.]+)$/.exec(url.pathname);
    if (m) {
      if (req.headers.authorization !== `Bearer ${opts.token}`) {
        res.writeHead(401).end();
        return;
      }
      const pic = pictures.get(m[1]!);
      pictureRequests.push(url.pathname);
      if (!pic) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'content-type': pic.type, 'content-length': pic.body.length }).end(pic.body);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if (!req.url?.startsWith('/api/websocket')) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const c: Client = { ws, authed: false, subs: new Map() };
      clients.add(c);
      ws.on('close', () => clients.delete(c));
      ws.on('message', (raw) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(String(raw));
        } catch {
          return;
        }
        // HA accepts batched messages as a JSON array.
        for (const m of Array.isArray(parsed) ? parsed : [parsed]) handleMessage(c, m as Record<string, unknown>);
      });
      ws.send(JSON.stringify({ type: 'auth_required', ha_version: HA_VERSION }));
    });
  });

  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, bindHost, resolve));
  const port = (server.address() as AddressInfo).port;

  Object.assign(fake, {
    port,
    url: `ws://${bindHost}:${port}/api/websocket`,
    house,
    wled,
    calls,
    getState: (id: string) => states.get(id),
    setState,
    pictureRequests,
    setPicture: (entityId: string, bands: Band[], format: PictureFormat = 'png') => {
      pictures.set(entityId, { type: format === 'png' ? 'image/png' : 'image/jpeg', body: makePicture(bands, format) });
      const cur = states.get(entityId);
      setState(entityId, cur?.state ?? 'playing', { ...(cur?.attributes ?? {}), entity_picture: `/api/media_player_proxy/${entityId}?cache=${++pictureCounter}` });
    },
    dropClients: () => {
      for (const c of clients) c.ws.terminate();
    },
    close: async () => {
      for (const c of clients) c.ws.terminate();
      wss.close();
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
      await wled.close();
    },
  });
  return fake;
}
