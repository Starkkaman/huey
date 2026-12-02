// End to end: /api/live inside the Huey server (production ingress guard), against the fake HA and its fake WLED.
import type { IncomingMessage } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { startFakeHa, type FakeHa } from '../../test/fake-ha/src/index.js';
import { startApp, type App } from '../src/app.js';
import { SUPERVISOR_INGRESS_IP, upgradeRoute } from '../src/ingress.js';

const TOKEN = 'test-token';
const STRIP = 'light.tv_strip';
type Msg = { t: string; leds?: string; n?: number; code?: string; entity_id?: string };

async function until<T>(fn: () => T | undefined | false, timeout = 4000): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('live LED feed end to end', () => {
  let fake: FakeHa;
  let app: App;
  let dir: string;
  const sockets: WebSocket[] = [];

  const connect = async (query: string) => {
    // As the Supervisor's ingress proxy forwards it (path after the ingress token), from loopback.
    const ws = new WebSocket(`ws://127.0.0.1:${app.port}/api/hassio_ingress/abc123/api/live${query}`);
    sockets.push(ws);
    const msgs: Msg[] = [];
    let closed = false;
    ws.on('message', (raw) => msgs.push(JSON.parse(String(raw)) as Msg));
    ws.on('close', () => (closed = true));
    await new Promise((r, j) => {
      ws.once('open', r);
      ws.once('error', j);
    });
    return { msgs, closed: () => closed, frames: () => msgs.filter((m) => m.t === 'frame') };
  };

  beforeAll(async () => {
    fake = await startFakeHa({ token: TOKEN });
    dir = await mkdtemp(path.join(tmpdir(), 'huey-live-'));
    // dev: false = the add-on's ingress guard (loopback is allowed, like the Supervisor proxy).
    app = await startApp({ port: 0, host: '127.0.0.1', haUrl: fake.url, haToken: TOKEN, webDir: dir, dataDir: dir, dev: false });
    await until(() => app.live.ready && app.live.modelLight(STRIP));
  });
  afterAll(async () => {
    for (const ws of sockets) ws.close();
    await app.close();
    await fake.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('streams the WLED strip: hello with the segment length, then its LEDs as WLED shows them', async () => {
    const c = await connect(`?entity_id=${STRIP}`);
    await until(() => c.frames().length >= 1);
    expect(c.msgs[0]).toEqual({ t: 'hello', entity_id: STRIP, n: 60 });
    const want = fake.wled
      .pixels()
      .map((p) => p.map((x) => x.toString(16).toUpperCase().padStart(2, '0')).join(''))
      .join('');
    expect(c.frames()[0]!.leds).toBe(want);
    expect(c.frames()[0]!.leds).toMatch(/^[0-9A-F]{360}$/);
    // Global brightness 128 of the fake's start state is in the frame (255,120,40 → 128,60,20).
    expect(c.frames()[0]!.leds!.slice(0, 6)).toBe('803C14');
    expect(fake.wled.wsConnects).toBe(1);
  });

  it('sends off when the strip is switched off', async () => {
    const c = await connect(`?entity_id=${STRIP}`);
    await until(() => c.frames().length >= 1);
    await fetch(`http://${fake.wled.host}/json/state`, { method: 'POST', body: JSON.stringify({ on: false }) });
    await until(() => c.msgs.at(-1)?.t === 'off');
    await fetch(`http://${fake.wled.host}/json/state`, { method: 'POST', body: JSON.stringify({ on: true }) });
    await until(() => c.msgs.at(-1)?.t === 'frame');
  });

  it('unknown entity and a light that is not WLED: error, then close', async () => {
    const a = await connect('?entity_id=light.no_such_light');
    await until(() => a.closed());
    expect(a.msgs).toMatchObject([{ t: 'error', code: 'unknown_entity' }]);
    const b = await connect('?entity_id=light.kitchen_pendant_left');
    await until(() => b.closed());
    expect(b.msgs).toMatchObject([{ t: 'error', code: 'not_wled' }]);
    const c = await connect('');
    await until(() => c.closed());
    expect(c.msgs).toMatchObject([{ t: 'error', code: 'unknown_entity' }]);
  });
});

describe('ingress guard on websocket upgrades', () => {
  const req = (url: string, remoteAddress: string) => ({ url, socket: { remoteAddress } }) as unknown as IncomingMessage;
  it('applies to /api/live like /api/ws', () => {
    const live = '/api/hassio_ingress/abc123/api/live?entity_id=light.x';
    expect(upgradeRoute(req(live, SUPERVISOR_INGRESS_IP), false)).toBe('live');
    expect(upgradeRoute(req('/api/live?entity_id=light.x', '127.0.0.1'), false)).toBe('live');
    expect(upgradeRoute(req(live, '203.0.113.7'), false)).toBeNull();
    expect(upgradeRoute(req('/api/ws', '203.0.113.7'), false)).toBeNull();
    expect(upgradeRoute(req('/api/ws', SUPERVISOR_INGRESS_IP), false)).toBe('ws');
    // Dev mode allows everyone, as for /api/ws.
    expect(upgradeRoute(req(live, '203.0.113.7'), true)).toBe('live');
    expect(upgradeRoute(req('/api/other', SUPERVISOR_INGRESS_IP), false)).toBeNull();
  });
});
