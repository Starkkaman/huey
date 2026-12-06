// UI tests: the web app against the real dev stack (fake HA "Demo House" + Huey server + Vite) in Chromium.
// Run: pw-node --test test/ui/   (Playwright comes from pw-node's NODE_PATH; never `playwright install`).
// Colour tests assert on fake-HA state (what the lights really did, through the server's rate limiter) and, as a
// second layer, on what the client sent: outgoing websocket messages are recorded in the page (window.__sent),
// incoming ones from /api/ws in window.__recv.
/* global document, window, getComputedStyle, localStorage, innerHeight, innerWidth */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { TIMEOUT, slowDown, startStack } from './stack.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const WS = require('ws');
let stack, browser;
const errors = [];
const NO_SRC = 'No colour sources yet — set one up in Settings';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 5000, what = 'condition') {
  const t0 = Date.now();
  for (;;) {
    const v = await fn(); if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}
/** Settles p, or rejects after ms: a lost message must fail the test, never hang the run. */
const within = (p, ms, what) => {
  let t; const timer = new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`no ${what} within ${ms} ms`)), ms); });
  return Promise.race([p, timer]).finally(() => clearTimeout(t));
};
/** A side connection to the Huey server: sends msg (if any), returns { hello, result }. The listener goes on before
 *  `open`: the server's hello can arrive in the same tick. */
async function huey(msg) {
  const s = new WS(`ws://127.0.0.1:${stack.ports.server}/api/ws`);
  try {
    return await new Promise((res, rej) => {
      const out = {}; const t = setTimeout(() => rej(new Error('no answer from the server')), 5000);
      s.once('error', rej);
      s.on('message', (d) => {
        const m = JSON.parse(String(d));
        if (m.type === 'hello') { out.hello = m; if (!msg) { clearTimeout(t); res(out); } else s.send(JSON.stringify({ ...msg, id: 1 })); }
        if (m.type === 'result' && m.id === 1) { clearTimeout(t); out.result = m; res(out); }
      });
    });
  } finally { s.close(); }
}
/** A connection to the fake HA: get_states and the state_changed events. */
async function ha() {
  // The listener goes on before `open`: fake HA sends auth_required as soon as the socket is up, and it can arrive in
  // the same read as the upgrade response, i.e. before an `await` on `open` gets to add the listener (lost, and the
  // auth wait then hung the whole run forever).
  const s = new WS(`ws://127.0.0.1:${stack.ports.ha}/api/websocket`);
  let n = 0; const wait = new Map(), events = [];
  try {
    await within(new Promise((res, rej) => {
      s.once('error', rej);
      s.on('message', (d) => {
        const m = JSON.parse(String(d));
        if (m.type === 'auth_required') s.send(JSON.stringify({ type: 'auth', access_token: stack.token }));
        else if (m.type === 'auth_ok') res();
        else if (m.type === 'result') wait.get(m.id)?.(m);
        else if (m.type === 'event') events.push(m.event);
      });
    }), TIMEOUT, 'fake HA auth');
  } catch (e) { s.terminate(); throw e; }
  const cmd = (m) => { const id = ++n; return within(new Promise((res) => { wait.set(id, res); s.send(JSON.stringify({ ...m, id })); }), TIMEOUT, `fake HA answer to ${m.type}`).finally(() => wait.delete(id)); };
  return {
    events, close: () => s.close(),
    subscribe: () => cmd({ type: 'subscribe_events', event_type: 'state_changed' }),
    async states() { const r = await cmd({ type: 'get_states' }); return new Map(r.result.map((x) => [x.entity_id, x])); },
  };
}
const hueD = (a, b) => Math.abs(((((a - b) % 360) + 540) % 360) - 180);
const store = () => { try { return JSON.parse(readFileSync(path.join(stack.data, 'huey.json'), 'utf8')); } catch { return null; } };

before(async () => {
  stack = await startStack({ base: Number(process.env.HUEY_UI_PORT_BASE ?? 18500) });
  browser = await chromium.launch();
  assert.equal((await huey({ type: 'settings', patch: { theme: 'night' } })).result.ok, true, 'night theme for the run');
  assert.equal((await huey({ type: 'wizardDone' })).result.ok, true, 'setup done: no wizard over the app (wizard.test.mjs covers it)');
});
after(async () => { await browser?.close(); await stack?.stop(); });

async function open(w = 390, h = 844) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: 'dark' });
  await ctx.addInitScript(() => {
    localStorage.setItem('huey.theme', 'night');
    window.__sent = []; window.__recv = [];
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (d) { try { window.__sent.push(Object.assign(JSON.parse(d), { at: performance.now() })); } catch { /* not json */ } return send.call(this, d); };
    const Orig = WebSocket;
    window.WebSocket = class extends Orig {
      constructor(...a) {
        super(...a);
        if (!String(a[0]).includes('/api/ws')) return; // not Vite's HMR socket
        window.__ws = this;
        this.addEventListener('message', (e) => { try { window.__recv.push(JSON.parse(e.data)); } catch { /* not json */ } });
      }
    };
  });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  await slowDown(page);
  await page.goto(stack.url);
  await page.waitForSelector('.rcard[data-room="kitchen"]', { state: 'attached' });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
  return page;
}
/** The light as the server last described it (snapshot + patches seen by the page). */
const srvLight = (p, id) => p.evaluate((lid) => {
  let l = null;
  for (const m of window.__recv) {
    if (m.type === 'snapshot') l = structuredClone(m.lights.find((x) => x.id === lid) ?? null);
    if (m.type === 'lights' && l) for (const q of m.lights) if (q.id === lid) for (const [k, v] of Object.entries(q)) { if (v === null) delete l[k]; else l[k] = v; }
  }
  return l;
}, id);
const stripIsStrip = async (p) => (await srvLight(p, 'light.tv_strip'))?.kind === 'strip';
/** A point on the ring far from every puck; at(deg) gives points on that circle. */
async function ringSpot(p) {
  const g = await p.evaluate(() => {
    const w = document.querySelector('#wheel').getBoundingClientRect(), c = [w.x + w.width / 2, w.y + w.height / 2];
    const pk = [...document.querySelectorAll('.puck:not(.hide), .spk')].map((e) => { const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; });
    const R = (w.width / 2 - 34) * 0.8; let best = 0, bd = -1;
    for (let a = 0; a < 360; a += 5) { const x = c[0] + R * Math.cos(a * Math.PI / 180), y = c[1] + R * Math.sin(a * Math.PI / 180), d = Math.min(...pk.map((q) => Math.hypot(q[0] - x, q[1] - y))); if (d > bd) { bd = d; best = a; } }
    return { c, R, a: best };
  });
  return { a: g.a, at: (deg) => [g.c[0] + g.R * Math.cos(deg * Math.PI / 180), g.c[1] + g.R * Math.sin(deg * Math.PI / 180)] };
}
/** Wait until fake HA shows every light at the hue of the last setMany frame. */
async function haFollows(h, last, ms = 6000) {
  let got = [];
  try {
    await waitFor(async () => {
      const st = await h.states();
      got = [...last].map(([id, hs]) => [id, hs[0], st.get(id)?.attributes.hs_color?.[0]]);
      return got.every(([, want, is]) => is != null && hueD(want, is) < 1.5);
    }, ms, 'fake HA to follow the drag');
  } catch { /* reported below */ }
  for (const [id, want, is] of got) assert.ok(is != null && hueD(want, is) < 1.5, `fake HA ${id}: hue ${is} for ${want}`);
}
const head = (p) => p.$eval('#selHead', (e) => e.textContent);
const sent = (p, type) => p.evaluate((t) => window.__sent.filter((m) => m.type === t), type);
const box = (p, s) => p.$eval(s, (e) => { const r = e.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map(Math.round); });
const pickStrip = (p) => p.click('#roomGrid .bd[data-l="light.tv_strip"]');
const pickRoom = (p, id) => p.click(`#roomGrid .rcard[data-room="${id}"] .rn`); // the name row (a card's centre may be a dot)

describe('Huey UI', () => {
  test('1. rooms render from the Demo House', async () => {
    const p = await open();
    const names = await p.$$eval('#roomGrid .rcard .nm', (es) => es.map((e) => e.textContent));
    for (const n of ['Living Room', 'Kitchen', 'Bedroom', 'Studio', 'Porch']) assert.ok(names.includes(n), `room ${n}`);
    assert.equal(await p.$$eval('.rcard[data-room="kitchen"] .bd', (es) => es.length), 3);
    const bars = await p.$$eval('.rcard[data-room="living_room"] .bd.strip', (es) => es.length);
    assert.equal(bars, (await stripIsStrip(p)) ? 1 : 0, 'a strip (driver with stops) is a mini LED bar, anything else a dot');
    assert.match(await p.$eval('#kick', (e) => e.textContent), /of \d+ on/);
    await p.context().close();
  });

  test('2. tap select is additive; Clear and Undo work', async () => {
    const p = await open();
    await pickRoom(p, 'kitchen');
    assert.equal(await head(p), 'Kitchen');
    await pickRoom(p, 'studio');
    assert.equal(await head(p), 'Kitchen + Studio');
    await p.click('#clrB');
    assert.equal(await head(p), 'Nothing selected');
    await p.click('#undoB');
    assert.equal(await head(p), 'Kitchen + Studio');
    const w = await box(p, '#wheel');
    await p.mouse.click(w[0] + 4, w[1] + 4); // the empty corner round the wheel clears
    assert.equal(await head(p), 'Nothing selected');
    await p.context().close();
  });

  test('3. no shift: room cards and the wheel stay put across selection changes', async () => {
    for (const [w, h, s] of [[390, 844, '#roomGrid .rcard[data-room="kitchen"]'], [961, 601, '.rr[data-room="kitchen"]']]) {
      const p = await open(w, h);
      const tap = (q) => (w > 900 ? p.click(`.rr[data-room="${q}"] .rr-main`) : pickRoom(p, q));
      const b0 = [await box(p, s), await box(p, '#wheel')];
      await tap('kitchen'); assert.deepEqual([await box(p, s), await box(p, '#wheel')], b0, `${w}: one room`);
      await tap('living_room'); assert.deepEqual([await box(p, s), await box(p, '#wheel')], b0, `${w}: room + strip`);
      await p.click('#clrB'); assert.deepEqual([await box(p, s), await box(p, '#wheel')], b0, `${w}: cleared`);
      await p.context().close();
    }
  });

  test('3b. desktop room rows: tapping a dot adds or removes just that light (1440x900)', async () => {
    const p = await open(1440, 900);
    const row = '#roomList .rr[data-room="kitchen"]', dot = `${row} .bd[data-l="light.kitchen_pendant_left"]`;
    const count = () => p.evaluate(() => document.querySelectorAll('#roomList .bd.picked').length);
    const checked = () => p.$eval(`${row} .rr-main`, (e) => e.getAttribute('aria-checked'));
    const ids = await p.$$eval(`${row} .bd`, (es) => es.map((e) => e.dataset.l));
    assert.equal(ids.length, 3, 'one dot per kitchen light');
    // Hit areas ≥ 44 px, dots ≥ 28 px; bars for strips.
    const sizes = await p.$$eval('#roomList .bd', (es) => es.map((e) => { const r = e.getBoundingClientRect(), i = e.querySelector('i').getBoundingClientRect(); return [e.dataset.l, r.width, r.height, i.width, i.height, e.classList.contains('strip')]; }));
    for (const [id, w, h, iw, ih, strip] of sizes) {
      assert.ok(w >= 44 && h >= 44, `${id}: hit area ${w}x${h}`);
      if (!strip) assert.ok(iw >= 28 && ih >= 28, `${id}: dot ${iw}x${ih}`);
    }
    if (await stripIsStrip(p)) assert.equal(await p.$$eval('#roomList .rr[data-room="living_room"] .bd.strip', (es) => es.length), 1, 'the strip is a tappable bar');
    assert.equal(await count(), 0);
    assert.equal(await checked(), 'false');
    const w0 = await box(p, '#wheel');
    await p.click(dot);
    assert.equal(await count(), 1, 'just that light');
    assert.equal(await p.$eval(dot, (e) => e.getAttribute('aria-pressed')), 'true');
    assert.match(await p.$eval(dot, (e) => e.getAttribute('aria-label')), /^Kitchen Pendant Left, on$/);
    assert.equal(await checked(), 'mixed', 'the room checkbox is partial');
    assert.ok(await p.$eval(`${row} .cb`, (e) => e.classList.contains('mix')));
    assert.deepEqual(await box(p, '#wheel'), w0, 'the wheel stays put');
    await p.click(dot);
    assert.equal(await count(), 0, 'tapping again removes it');
    assert.equal(await p.$eval(dot, (e) => e.getAttribute('aria-pressed')), 'false');
    assert.equal(await checked(), 'false');
    // The checkbox still takes the whole room, the chevron still opens the room sheet.
    await p.click(`${row} .rr-main`);
    assert.equal(await count(), 3);
    assert.equal(await checked(), 'true');
    await p.click(`${row} .rr-more`);
    await waitFor(() => p.$eval('#bulbSheet', (e) => e.classList.contains('open')), 3000, 'room sheet open');
    await p.context().close();
  });

  test('4. a ring drag rotates every selected light by the same angle (fake HA + setMany)', async () => {
    const p = await open(), h = await ha();
    await pickRoom(p, 'kitchen'); await pickRoom(p, 'studio');
    await p.waitForTimeout(400);
    const g = await ringSpot(p), at = g.at;
    await p.evaluate(() => (window.__sent.length = 0));
    await p.mouse.move(...at(g.a)); await p.mouse.down();
    for (let k = 1; k <= 12; k++) { await p.mouse.move(...at(g.a + k * 4)); await p.waitForTimeout(20); }
    await p.mouse.up(); await p.waitForTimeout(100);
    const msgs = await sent(p, 'setMany');
    assert.ok(msgs.length >= 2, 'several setMany frames');
    const first = new Map(msgs[0].items.map((i) => [i.lightId, i.hs])), last = new Map(msgs.at(-1).items.map((i) => [i.lightId, i.hs]));
    const ids = [...last.keys()].filter((id) => first.get(id) && last.get(id));
    assert.ok(ids.length >= 2, `the selected colour lights are all in the frames (${ids.join(', ')})`);
    const d = ids.map((id) => (((last.get(id)[0] - first.get(id)[0]) % 360) + 360) % 360);
    assert.ok(d[0] > 10, `rotated (${d[0]}°)`);
    for (const x of d) assert.ok(Math.abs(x - d[0]) < 1.5, `same angle for all: ${d.join(', ')}`);
    const gaps = msgs.slice(1).map((m, i) => m.at - msgs[i].at);
    assert.ok(Math.min(...gaps) >= 30, `at most ~30 setMany a second (gaps ${gaps.map(Math.round).join(', ')} ms)`);
    // the lights themselves: fake HA ends at the last frame's hue, through the server's rate limiter
    await haFollows(h, new Map(ids.map((id) => [id, last.get(id)])));
    h.close(); await p.context().close();
  });

  test('5. strip stops: 3 read back from the strip\'s gradient; Colours N sends only `stops`; the server stores them', async () => {
    const p = await open();
    await pickStrip(p);
    if (await stripIsStrip(p)) {
      assert.equal(await p.$$eval('.spk', (es) => es.length), 3, 'three stops by default');
      await p.evaluate(() => (window.__sent.length = 0));
      // Strips take 1–3 colours (since 0.1.6): the Colours picker offers 1, 2 and 3 only.
      await p.click('#nKey');
      assert.deepEqual(await p.$$eval('#nPop button', (es) => es.filter((e) => !e.hidden).map((e) => e.dataset.n)), ['1', '2', '3'], 'Colours picker max is 3');
      await p.click('#nKey');
      for (const n of [2, 3, 1]) {
        await p.click('#nKey'); await p.click(`#nPop [data-n="${n}"]`); await p.waitForTimeout(100);
        assert.equal(await p.$$eval('.spk', (es) => es.length), n, `${n} stop pucks`);
        assert.equal(await p.$eval('#nVal', (e) => e.textContent), String(n));
      }
      const stops = await sent(p, 'stops');
      assert.deepEqual(stops.map((m) => m.stops.length), [2, 3, 1], 'one stops message per pick');
      assert.equal(stops.at(-1).lightId, 'light.tv_strip');
      assert.deepEqual((await sent(p, 'setMany')).filter((m) => m.items.some((i) => i.lightId === 'light.tv_strip')), [], 'no setMany next to stops');
      await waitFor(() => store()?.stops?.['light.tv_strip']?.length === 1, 3000, 'the server to store 1 stop');
      const grad = await p.$eval('#roomGrid .bd[data-l="light.tv_strip"]', (e) => e.style.getPropertyValue('--grad'));
      assert.ok(!grad.includes('gradient'), `solid strip (${grad})`);
    } else {
      // no driver declares maxStops yet: the strip is a plain colour light in the UI
      assert.equal(await p.$$eval('.spk', (es) => es.length), 0, 'no stop pucks on a non-strip');
      assert.equal(await p.isVisible('#nKey'), false, 'no Colours picker');
      await p.evaluate(() => window.__ws.send(JSON.stringify({ type: 'stops', id: 'ui5', lightId: 'light.tv_strip', stops: [[200, 0.8], [260, 0.6]] })));
      const r = await waitFor(() => p.evaluate(() => window.__recv.find((m) => m.type === 'result' && m.id === 'ui5')), 3000, 'the stops result');
      assert.equal(r.ok, false);
      assert.match(r.error, /not supported yet/);
      assert.deepEqual(store()?.stops?.['light.tv_strip'], [[200, 0.8], [260, 0.6]], 'stored anyway');
    }
    await p.context().close();
  });

  test('6. the Strip tab shows only with a strip picked; its effects come from the strip', async () => {
    const p = await open();
    await pickRoom(p, 'kitchen');
    await p.click('#fxK');
    assert.equal(await p.isVisible('#fxTabs'), false, 'no tabs without a strip');
    await p.click('#fxSheet .sh-x');
    await pickStrip(p);
    await p.click('#fxK');
    if (!(await stripIsStrip(p))) {
      assert.equal(await p.isVisible('#fxTabs'), false, 'no tabs: the strip is not a strip yet');
      await p.context().close(); return;
    }
    assert.equal(await p.isVisible('#fxTabs'), true, 'tabs with the strip');
    await p.click('#tabS');
    assert.equal(await p.isVisible('#pStrip'), true);
    assert.equal(await p.isVisible('#pLights'), false);
    const caps = (await srvLight(p, 'light.tv_strip')).caps;
    if (caps.effects?.length) assert.match(await p.$eval('#wFacts', (e) => e.textContent), new RegExp(`^${caps.effects.length} effects`));
    await p.context().close();
  });

  test('7. the brightness arc stays inside the OKLab hull of the picked colours', async () => {
    const p = await open();
    const okLab = ([r, g, b2]) => { const f = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; r = f(r); g = f(g); b2 = f(b2);
      const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b2), m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b2), s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b2);
      return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s]; };
    const segDist = (q, a, c) => { const d = a.map((v, i) => c[i] - v), L = d.reduce((s, v) => s + v * v, 0), t = L ? Math.max(0, Math.min(1, d.reduce((s, v, i) => s + v * (q[i] - a[i]), 0) / L)) : 0;
      return Math.hypot(...q.map((v, i) => v - (a[i] + d[i] * t))); };
    const hullDist = (q, P) => (P.length === 1 ? Math.hypot(...q.map((v, i) => v - P[0][i])) : Math.min(...P.flatMap((a, i) => P.slice(i + 1).map((c) => segDist(q, a, c)))));
    const read = () => p.evaluate(() => {
      const rgb = (s) => s.match(/\d+/g).slice(0, 3).map(Number);
      const lit = [...document.querySelectorAll('#roomGrid .bd.picked.lit:not(.strip)')].map((e) => rgb(e.style.getPropertyValue('--c')));
      const stops = [...document.querySelectorAll('.spk')].map((e) => rgb(e.style.getPropertyValue('--pc')));
      const got = [...document.querySelectorAll('.fillg path')].filter((s) => s.style.display !== 'none').map((s) => rgb(s.getAttribute('stroke')));
      return { want: [...lit, ...stops], got };
    });
    const cases = [['kitchen + studio + strip', async () => { await pickRoom(p, 'kitchen'); await pickRoom(p, 'studio'); await pickStrip(p); }]];
    if (await stripIsStrip(p)) cases.unshift(['strip, 2 stops', async () => { await pickStrip(p); await p.click('#nKey'); await p.click('#nPop [data-n="2"]'); }]);
    for (const [name, steps] of cases) {
      await steps(); await p.waitForTimeout(300);
      const r = await read(), P = r.want.map(okLab), worst = Math.max(...r.got.map((c) => hullDist(okLab(c), P)));
      assert.ok(r.got.length > 10 && r.want.length >= 2, `${name}: ${r.got.length} samples, ${r.want.length} colours`);
      assert.ok(worst < 0.02, `${name}: worst ${worst.toFixed(3)} OKLab from the mix of the picked colours`);
      await p.click('#clrB');
    }
    await p.context().close();
  });

  test('8. no console errors, no overflow at 390, no page scroll at 961x601, text ≥ 12px, targets ≥ 44px', async () => {
    const audit = (p) => p.evaluate(() => {
      const vis = (e) => { const r = e.getBoundingClientRect(), cs = getComputedStyle(e); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && +cs.opacity > 0 && !e.closest('[hidden],.sheet:not(.open),.menu:not(.open),.utoast:not(.show)'); };
      const small = [...document.querySelectorAll('body *')].filter((e) => vis(e) && [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) && parseFloat(getComputedStyle(e).fontSize) < 12)
        .map((e) => e.className || e.tagName);
      const tiny = [...document.querySelectorAll('button, [role=checkbox], input, a')].filter((e) => vis(e) && !e.classList.contains('hit')).map((e) => [e, e.getBoundingClientRect()])
        .filter(([, r]) => r.width < 44 || r.height < 44).map(([e, r]) => `${e.id || e.className || e.tagName} ${Math.round(r.width)}x${Math.round(r.height)}`);
      const n = [...document.querySelectorAll('button')].filter(vis).length;
      return { n, small, tiny, sw: document.documentElement.scrollWidth, sh: document.documentElement.scrollHeight, iw: innerWidth, ih: innerHeight };
    });
    const p = await open(390, 844);
    await pickRoom(p, 'kitchen'); await pickStrip(p);
    let a = await audit(p);
    assert.ok(a.n > 15, `audit sees the controls (${a.n} buttons)`);
    assert.ok(a.sw <= a.iw, `no horizontal overflow at 390 (${a.sw})`);
    assert.deepEqual(a.small, [], 'text ≥ 12px');
    assert.deepEqual(a.tiny, [], 'targets ≥ 44px');
    await p.click('#fxK'); await p.waitForTimeout(400);
    a = await audit(p);
    assert.deepEqual(a.small, [], 'effects: text ≥ 12px');
    await p.context().close();
    const k = await open(961, 601);
    await k.click('.rr[data-room="kitchen"] .rr-main');
    a = await audit(k);
    assert.ok(a.sh <= a.ih && a.sw <= a.iw, `no page scroll at 961x601 (${a.sw}x${a.sh})`);
    assert.deepEqual(a.small, [], 'kiosk: text ≥ 12px');
    assert.deepEqual(a.tiny, [], 'kiosk: targets ≥ 44px');
    await k.context().close();
    assert.deepEqual(errors, [], 'no console errors');
  });

  test('9. a fast drag survives the server rate limit: no errors, the lights end where the finger stopped', async () => {
    const e0 = errors.length, p = await open(), h = await ha();
    await h.subscribe();
    await pickRoom(p, 'kitchen'); await p.waitForTimeout(400);
    const g = await ringSpot(p);
    await p.evaluate(() => (window.__sent.length = 0));
    await p.mouse.move(...g.at(g.a)); await p.mouse.down();
    for (let k = 1; k <= 60; k++) await p.mouse.move(...g.at(g.a + k * 3)); // as fast as the browser takes it
    await p.mouse.up(); await p.waitForTimeout(100);
    const msgs = await sent(p, 'setMany'), last = new Map();
    for (const m of msgs) for (const i of m.items) if (i.hs) last.set(i.lightId, i.hs);
    assert.ok(msgs.length >= 3 && last.size >= 2, `several frames (${msgs.length}) for the colour lights (${[...last.keys()].join(', ')})`);
    await haFollows(h, last);
    const changes = h.events.filter((e) => e.data.entity_id === 'light.kitchen_pendant_left').length;
    assert.ok(changes < msgs.length, `rate-limited: ${changes} HA changes for ${msgs.length} frames`);
    await p.waitForTimeout(2000); // past the 1.5 s idle: the server's state shows, no snap back
    const dot = await p.$eval('#roomGrid .bd[data-l="light.kitchen_pendant_left"]', (e) => e.style.getPropertyValue('--c'));
    const srv = await srvLight(p, 'light.kitchen_pendant_left');
    assert.ok(hueD(srv.hs[0], last.get('light.kitchen_pendant_left')[0]) < 1.5, `server state ${srv.hs} = last frame (dot ${dot})`);
    assert.equal(await p.$$eval('.toast.err.show', (es) => es.length), 0, 'no error toast');
    assert.deepEqual(errors.slice(e0), [], 'no console errors');
    h.close(); await p.context().close();
  });

  test('10. settings round-trip through the server; hidden lights leave the UI', async () => {
    const p = await open();
    // glow off from the menu: stored by the server, a second screen gets it
    await p.click('#dotsB'); await p.click('#glowB');
    await waitFor(async () => (await huey()).hello.settings.glow === false, 3000, 'glow off on the server');
    const q = await open(961, 601);
    assert.equal(await q.evaluate(() => document.documentElement.classList.contains('glow')), false, 'second screen without glow');
    await p.click('#glowB');
    await waitFor(() => q.evaluate(() => document.documentElement.classList.contains('glow')), 3000, 'glow back on the second screen');
    // theme day on one screen → the other follows
    await p.click('#themeSeg [data-t="day"]');
    await waitFor(() => q.evaluate(() => document.documentElement.dataset.mode === 'day'), 3000, 'day on the second screen');
    await p.click('#themeSeg [data-t="night"]');
    await waitFor(() => q.evaluate(() => document.documentElement.dataset.mode === 'night'), 3000, 'night again');
    // hidden lights
    const dots = () => p.$$eval('.rcard[data-room="kitchen"] .bd', (es) => es.map((e) => e.dataset.l));
    assert.equal((await dots()).length, 3);
    assert.equal((await huey({ type: 'settings', patch: { hiddenLights: ['light.kitchen_counter'] } })).result.ok, true);
    await waitFor(async () => (await dots()).length === 2, 3000, 'the hidden light to go');
    assert.ok(!(await dots()).includes('light.kitchen_counter'));
    assert.equal(await q.$$eval('.rr[data-room="kitchen"] [data-l="light.kitchen_counter"]', (es) => es.length), 0, 'kiosk hides it too');
    assert.equal((await huey({ type: 'settings', patch: { hiddenLights: [] } })).result.ok, true);
    await waitFor(async () => (await dots()).length === 3, 3000, 'the light to come back');
    await q.context().close(); await p.context().close();
  });

  test('11. effects send the PROTOCOL params; Colour sync without sources says so', async () => {
    const p = await open();
    await pickRoom(p, 'kitchen');
    await p.click('#fxK'); await p.waitForTimeout(300);
    assert.equal(await p.$eval('#syncS', (e) => e.textContent), NO_SRC);
    await p.click('#driftT');
    const drift = (await sent(p, 'effectStart')).at(-1);
    assert.equal(drift.effect, 'drift');
    assert.deepEqual(Object.keys(drift.params).sort(), ['lapMin', 'spread']);
    assert.equal(drift.params.spread, 'together');
    await waitFor(() => p.$eval('#driftT', (e) => e.getAttribute('aria-pressed') === 'true'), 3000, 'drift running (server effects)');
    await p.click('.fxc[data-k="sunset"] .fxc-main');
    const sun = (await sent(p, 'effectStart')).at(-1);
    assert.equal(sun.effect, 'sunset');
    assert.deepEqual(sun.params, { speed: 0.5, intensity: 0.6, durationMin: 20 });
    await waitFor(() => p.$eval('.fxc[data-k="sunset"]', (e) => e.classList.contains('running')), 3000, 'sunset running');
    assert.equal(await p.$eval('#driftT', (e) => e.getAttribute('aria-pressed')), 'false', 'drift left without lights stops');
    await p.click('.fxc[data-k="sunset"] .stop');
    await waitFor(() => p.evaluate(() => window.__recv.filter((m) => m.type === 'effects').at(-1)?.effects.length === 0), 3000, 'no runs left');
    await p.context().close();
  });

  test('12. every effect button the UI shows starts without an error (built-ins, strip effects, palettes)', async () => {
    const p = await open();
    const runs = () => p.evaluate(() => window.__recv.filter((m) => m.type === 'effects').at(-1)?.effects ?? []);
    const bad = () => p.evaluate(() => window.__recv.filter((m) => (m.type === 'result' && !m.ok) || (m.type === 'toast' && m.kind === 'error')));
    const wled = async (path) => (await fetch(`http://127.0.0.1:${stack.ports.wled}${path}`)).json();
    // Lights tab: every built-in card starts its effect on the kitchen.
    await pickRoom(p, 'kitchen');
    await p.click('#fxK'); await p.waitForTimeout(200);
    const keys = await p.$$eval('#fxGrid .fxc', (es) => es.map((e) => e.dataset.k));
    assert.ok(keys.length >= 9, `built-in cards (${keys.join()})`);
    for (const k of keys) {
      await p.click(`.fxc[data-k="${k}"] .fxc-main`);
      await waitFor(async () => (await runs()).some((r) => r.effect === k), 3000, `${k} running`);
      assert.deepEqual(await bad(), [], `no error after starting ${k}`);
    }
    await p.click(`.fxc[data-k="${keys.at(-1)}"] .stop`);
    await waitFor(async () => (await runs()).length === 0, 3000, 'built-ins stopped');
    await p.click('#fxSheet .sh-x');
    // Strip tab: only the strip's own effects (caps.effects), each one starts natively on the fake WLED.
    await pickRoom(p, 'kitchen'); // unpick the kitchen again
    await pickStrip(p);
    await waitFor(() => stripIsStrip(p), 5000, 'the TV strip as a strip (fake WLED)');
    await p.click('#fxK'); await p.click('#tabS'); await p.waitForTimeout(200);
    const caps = (await srvLight(p, 'light.tv_strip')).caps, effList = await wled('/json/eff'), palList = await wled('/json/pal');
    const tiles = await p.$$eval('#wGrid .wt', (es) => es.map((e) => e.dataset.w));
    assert.ok(tiles.length > 0, 'strip effect tiles');
    for (const n of tiles) assert.ok(caps.effects.includes(n), `tile ${n} is one of the strip's effects`);
    for (const n of caps.effects) {
      await p.fill('#wSearch', n);
      const chips = await p.$$eval('#wRes .chip', (es) => es.map((e) => e.textContent));
      assert.ok(chips.every((c) => caps.effects.includes(c)), `search offers only strip effects (${chips})`);
      assert.ok(chips.includes(n), `search finds ${n}`);
      await p.click(`#wRes .chip >> text="${n}"`);
      await waitFor(async () => (await runs()).some((r) => r.native && r.params.fx === n), 3000, `${n} running`);
      await waitFor(async () => (await wled('/json/state')).seg[0].fx === effList.indexOf(n), 3000, `fake WLED on ${n}`);
      assert.deepEqual(await bad(), [], `no error after starting ${n}`);
    }
    const pals = await p.$$eval('#wPal .pal', (es) => es.map((e) => e.dataset.p));
    assert.ok(pals.length > 0, 'palette chips');
    for (const pal of pals) {
      assert.ok(caps.palettes.includes(pal), `palette ${pal} is one of the strip's`);
      await p.click(`#wPal .pal[data-p="${pal}"]`);
      await waitFor(async () => (await wled('/json/state')).seg[0].pal === palList.indexOf(pal), 3000, `fake WLED palette ${pal}`);
      assert.deepEqual(await bad(), [], `no error after palette ${pal}`);
    }
    await p.click('#wStop');
    await waitFor(async () => (await runs()).length === 0, 3000, 'strip effect stopped');
    await p.context().close();
  });
});

/* ---------- 0.2.2: the audit's fixes ---------- */
const snapLights = (p) => p.evaluate(() => window.__recv.find((m) => m.type === 'snapshot').lights);
const centre = (p, s) => p.$eval(s, (e) => { const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; });
const wheelGeo = (p) => p.$eval('#wheel', (e) => { const r = e.getBoundingClientRect(), S = r.width, R = S / 2 - 34; return { c: [r.x + S / 2, r.y + S / 2], S, R, Ri: R * 0.56 }; });

describe('Huey UI: audit fixes (0.2.2)', () => {
  test('A1. a room with a light group: each action reaches the group or its members, never both', async () => {
    const p = await open(390, 844);
    const group = (await snapLights(p)).find((l) => l.members?.length);
    assert.ok(group, 'the Demo House has a light group');
    await pickRoom(p, group.roomId);
    await p.click('#harmBtns .hb[data-m="same"]');
    await p.waitForTimeout(300);
    const items = (await sent(p, 'setMany')).flatMap((m) => m.items.map((i) => i.lightId));
    assert.ok(items.length > 0, 'Same sent colours');
    const both = (ids) => ids.includes(group.id) && group.members.some((m) => ids.includes(m));
    assert.equal(both(items), false, `setMany: the group or its members, not both (${items})`);
    await p.click('#pad'); await p.waitForTimeout(300);
    const pw = (await sent(p, 'power')).at(-1);
    assert.ok(pw, 'power sent');
    assert.equal(both(pw.lightIds), false, `power: the group or its members, not both (${pw.lightIds})`);
    await p.click('#pad'); await p.waitForTimeout(300);
    await p.context().close();
  });

  test('A2. offline: the I/O paddle keeps the real state; one banner, gone on reconnect', async () => {
    const p = await open(390, 844);
    await pickRoom(p, 'kitchen');
    const before = await p.$eval('#pad', (e) => e.getAttribute('aria-pressed'));
    await p.context().setOffline(true);
    await p.evaluate(() => window.__ws.close());
    await waitFor(() => p.$eval('#conn', (e) => !e.hidden), 3000, 'the banner');
    const n0 = (await sent(p, 'power')).length;
    await p.click('#pad'); await p.waitForTimeout(400);
    assert.equal(await p.$eval('#pad', (e) => e.getAttribute('aria-pressed')), before, 'the paddle did not flip');
    assert.equal((await sent(p, 'power')).length, n0, 'nothing sent');
    assert.equal(await p.$eval('#conn', (e) => e.textContent), 'Can’t reach Home Assistant — retrying');
    assert.equal(await p.$$eval('#conn, .conn', (es) => es.filter((e) => !e.hidden).length), 1, 'one banner');
    await p.context().setOffline(false);
    await waitFor(() => p.$eval('#conn', (e) => e.hidden), 15000, 'the banner to clear on reconnect');
    await p.context().close();
  });

  test('A3. house dots: a tap goes to the nearest dot, hit areas do not overlap', async () => {
    // two lights in different rooms at almost the same colour: their house dots sit side by side
    assert.equal((await huey({ type: 'setMany', items: [{ lightId: 'light.kitchen_pendant_left', hs: [200, 0.9] }, { lightId: 'light.living_room_ceiling', hs: [202, 0.9] }] })).result.ok, true);
    await sleep(600);
    const p = await open(390, 844);
    const dots = await p.$$eval('.hdot', (es) => es.map((e) => { const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, room: e.dataset.room, l: e.dataset.l }; }));
    let best = null;
    for (let i = 0; i < dots.length; i++) for (let j = i + 1; j < dots.length; j++) {
      const a = dots[i], b = dots[j], d = Math.hypot(a.x - b.x, a.y - b.y);
      if (a.room !== b.room && d < 40 && (!best || d < best.d)) best = { a, b, d };
    }
    assert.ok(best, 'two dots of different rooms close together');
    // closer to the earlier dot (a), inside the later dot's (b) old 44px square
    const x = best.a.x + (best.b.x - best.a.x) * 0.35, y = best.a.y + (best.b.y - best.a.y) * 0.35;
    await p.mouse.click(x, y); await p.waitForTimeout(300);
    assert.equal(await p.$eval(`#roomGrid .bd[data-l="${best.a.l}"]`, (e) => e.getAttribute('aria-pressed')), 'true', `the nearest dot's room (${best.a.room}) is picked`);
    assert.notEqual(await p.$eval(`#roomGrid .bd[data-l="${best.b.l}"]`, (e) => e.getAttribute('aria-pressed')), 'true', `not the other room (${best.b.room})`);
    await p.context().close();
  });

  test('A4. a white-only light: its dot stays in the white centre while dragging, no snap back', async () => {
    const p = await open(390, 844);
    const wl = (await snapLights(p)).find((l) => l.available && l.caps.white && !l.caps.colour && l.kind !== 'onoff');
    assert.ok(wl, 'a white-only light');
    await p.click(`#roomGrid .bd[data-l="${wl.id}"]`); await p.waitForTimeout(300);
    const g = await wheelGeo(p), sel = `#wheel .puck[data-key="${wl.id}"]`, [x0, y0] = await centre(p, sel);
    const tgt = [g.c[0] + g.R * 0.85 * Math.cos(-2.4), g.c[1] + g.R * 0.85 * Math.sin(-2.4)];
    await p.mouse.move(x0, y0); await p.mouse.down();
    for (let i = 1; i <= 20; i++) { await p.mouse.move(x0 + (tgt[0] - x0) * i / 20, y0 + (tgt[1] - y0) * i / 20); await p.waitForTimeout(16); }
    await p.waitForTimeout(100);
    const [mx, my] = await centre(p, sel);
    assert.ok(Math.hypot(mx - g.c[0], my - g.c[1]) <= g.Ri, `mid-drag the dot is inside the white centre (${Math.round(Math.hypot(mx - g.c[0], my - g.c[1]))} > ${Math.round(g.Ri)})`);
    await p.mouse.up(); await p.waitForTimeout(200);
    const [ux, uy] = await centre(p, sel);
    await p.waitForTimeout(2200);
    const [ex, ey] = await centre(p, sel);
    assert.ok(Math.hypot(ex - ux, ey - uy) < 4, `no snap back after release (${Math.round(Math.hypot(ex - ux, ey - uy))}px)`);
    await p.context().close();
  });

  test('A5. keyboard: dots are sliders; arrows nudge (Shift = more); house dots pick with Enter; visible focus', async () => {
    const p = await open(390, 844);
    await p.focus('.hdot'); await p.keyboard.press('Enter'); await p.waitForTimeout(300);
    assert.ok(await p.evaluate(() => document.querySelectorAll('#roomGrid .bd[aria-pressed=true]').length > 0), 'Enter on a house dot picks its room');
    await p.click('#clrB'); await pickRoom(p, 'kitchen'); await p.waitForTimeout(300);
    const pk = '#wheel .puck:not(.hide)';
    const a = await p.$eval(pk, (e) => ({ tab: e.tabIndex, role: e.getAttribute('role'), vt: e.getAttribute('aria-valuetext'), key: e.dataset.key }));
    assert.equal(a.tab, 0, 'focusable'); assert.equal(a.role, 'slider');
    assert.match(a.vt ?? '', /hue \d+°, saturation \d+%|white \d+ ?K/i);
    await p.focus(pk);
    const now = () => p.$eval(pk, (e) => +e.getAttribute('aria-valuenow'));
    const n0 = (await sent(p, 'setMany')).length, v0 = await now();
    await p.keyboard.press('ArrowRight'); await p.waitForTimeout(200);
    assert.ok((await sent(p, 'setMany')).length > n0, 'an arrow sends a colour');
    const v1 = await now();
    await p.keyboard.press('Shift+ArrowRight'); await p.waitForTimeout(200);
    const v2 = await now(), d = (a, b) => (v0 > 360 ? Math.abs(a - b) : hueD(a, b)); // kelvin or hue
    assert.ok(d(v0, v1) > 0 && d(v1, v2) > d(v0, v1), `Shift takes a bigger step (${v0} → ${v1} → ${v2})`);
    assert.notEqual(await p.$eval(pk, (e) => getComputedStyle(e).outlineStyle), 'none', 'focus ring');
    await p.context().close();
  });

  test('A7. idle: no animation frames while nothing moves', async () => {
    const p = await open(390, 844);
    await p.waitForTimeout(2500);
    const n = await p.evaluate(() => new Promise((res) => {
      let k = 0; const raf = window.requestAnimationFrame.bind(window);
      window.requestAnimationFrame = (f) => { k++; return raf(f); };
      setTimeout(() => res(k), 2000);
    }));
    assert.ok(n < 10, `idle frames in 2 s: ${n}`);
    await p.context().close();
  });

  test('A8/A11. 360 px: the tiles row scrolls with an edge fade; strip-picked tiles ≥ 44 px; the Effects heading is not cut', async () => {
    const p = await open(360, 720);
    await pickRoom(p, 'kitchen'); await p.waitForTimeout(200);
    const o = await p.$eval('#optRow', (e) => ({ over: e.scrollWidth > e.clientWidth + 1, mask: getComputedStyle(e).maskImage || getComputedStyle(e).webkitMaskImage }));
    if (o.over) assert.notEqual(o.mask, 'none', 'an overflowing tiles row fades at its edge');
    await pickStrip(p); await p.waitForTimeout(200);
    const w = await p.$$eval('#harmBtns .hb', (es) => es.map((e) => Math.round(e.getBoundingClientRect().width)));
    assert.ok(w.every((x) => x >= 44), `tiles ≥ 44 px (${w})`);
    const o2 = await p.$eval('#optRow', (e) => ({ over: e.scrollWidth > e.clientWidth + 1, mask: getComputedStyle(e).maskImage || getComputedStyle(e).webkitMaskImage }));
    if (o2.over) assert.notEqual(o2.mask, 'none', 'strip picked: the row fades at its edge');
    await p.click('#roomGrid .rcard[data-room="living_room"] .rn'); await p.waitForTimeout(200);
    await p.click('#fxK'); await p.waitForTimeout(500);
    const cut = await p.$$eval('#fxSheet .sh-hd .kick, #fxSheet .sh-hd h2', (es) => es.filter((e) => e.scrollWidth > e.clientWidth + 1 || (e.classList.contains('kick') && e.scrollHeight > e.clientHeight + 1)).map((e) => e.textContent));
    assert.deepEqual(cut, [], `Effects heading not clipped ${JSON.stringify(await p.$$eval('#fxSheet .sh-hd .kick, #fxSheet .sh-hd h2', (es) => es.map((e) => [e.textContent, e.scrollWidth, e.clientWidth, e.scrollHeight, e.clientHeight])))}`);
    await p.context().close();
  });

  test('A10. tour at 360x720: the tip never covers the wheel ring', async () => {
    const p = await open(360, 720);
    await p.click('#dotsB'); await p.click('#setupB');
    await waitFor(() => p.$eval('#wz', (e) => !e.hidden), 5000, 'the wizard');
    for (let i = 0; i < 5 && !/Step 4 of 5/.test(await p.$eval('#wz', (e) => e.textContent)); i++) { await p.click('#wzNext'); await p.waitForTimeout(300); }
    const covered = () => p.evaluate(() => {
      const w = document.querySelector('#wheel').getBoundingClientRect(), c = document.querySelector('#wz .wz-card').getBoundingClientRect();
      const R = w.width / 2 - 34, cx = w.x + w.width / 2, cy = w.y + w.height / 2; let n = 0;
      for (let a = 0; a < 360; a += 5) { const x = cx + R * Math.cos(a * Math.PI / 180), y = cy + R * Math.sin(a * Math.PI / 180); if (x > c.left && x < c.right && y > c.top && y < c.bottom) n++; }
      return n;
    });
    try {
      for (let t = 0; t < 6; t++) {
        await p.waitForTimeout(500);
        assert.equal(await covered(), 0, `tip ${t + 1}: the panel covers part of the ring`);
        if (!(await p.$('#wzTipN'))) break;
        await p.click('#wzTipN');
      }
    } finally {
      assert.equal((await huey({ type: 'wizardDone' })).result.ok, true);
      await p.context().close();
    }
  });

  test('A14/A15/A9. house dots clear the hint; reduced motion jumps; one verb, lights not bulbs', async () => {
    const p = await open(390, 844);
    const hit = await p.evaluate(() => {
      const h = document.querySelector('.whint').getBoundingClientRect();
      return [...document.querySelectorAll('.hdot')].filter((e) => { const r = e.getBoundingClientRect(); return r.left < h.right && r.right > h.left && r.top < h.bottom && r.bottom > h.top; }).map((e) => e.dataset.l);
    });
    assert.deepEqual(hit, [], 'no house dot on the hint');
    const words = await p.evaluate(() => [document.body.innerText, ...[...document.querySelectorAll('[aria-label],[title]')].map((e) => (e.getAttribute('aria-label') ?? '') + ' ' + (e.title ?? ''))].join(' '));
    // "Bulb" stays as a kind of light (Settings: Bulb / Strip / Group) and a fixture drawing; lights are never called bulbs
    assert.doesNotMatch(words.replace(/Icon for [^:]+: Bulb\b|· Bulb\b/g, ''), /\bbulbs?\b/i, `lights, not bulbs: ${words.match(/.{0,40}\bbulbs?\b.{0,20}/i)}`);
    assert.doesNotMatch(words, /\b(Tap|Tick|Choose|Select) (a|your) (room|light)/i, 'one verb: Pick');
    await p.emulateMedia({ reducedMotion: 'reduce' });
    await pickRoom(p, 'kitchen'); await p.waitForTimeout(300);
    await p.click('#harmBtns .hb[data-m="triad"]');
    await p.waitForTimeout(60);
    const pos = () => p.$$eval('#wheel .puck', (es) => es.map((e) => e.style.transform));
    const a = await pos(); await p.waitForTimeout(800); const b = await pos();
    assert.deepEqual(a, b, 'reduced motion: pucks jump to place');
    await p.context().close();
  });
});

describe('Huey UI: room on-counts and colour scene names (0.2.3)', () => {
  test('B1. desktop room rows show their on-count, live; 13 px or more', async () => {
    const p = await open(1440, 900);
    const row = '#roomList .rr[data-room="kitchen"]';
    const st = (sel) => p.$eval(`${sel} .rr-st`, (e) => e.textContent);
    const all = await p.$$eval('#roomList .rr', (es) => es.map((e) => [e.dataset.room, e.querySelector('.rr-st')?.textContent ?? null, e.querySelector('.rr-st') ? parseFloat(getComputedStyle(e.querySelector('.rr-st')).fontSize) : 0]));
    assert.ok(all.length >= 4, 'rows render');
    for (const [room, text, px] of all) {
      assert.match(String(text), /^(All on|All off|Offline|\d+ of \d+ on)$/, `${room}: "${text}"`);
      assert.ok(px >= 13, `${room}: ${px}px`);
    }
    const ids = await p.$$eval(`${row} .bd`, (es) => es.map((e) => e.dataset.l));
    assert.equal(ids.length, 3);
    assert.equal((await huey({ type: 'power', lightIds: ids, on: false })).result.ok, true);
    await waitFor(async () => (await st(row)) === 'All off', TIMEOUT, 'kitchen: All off');
    assert.equal((await huey({ type: 'power', lightIds: [ids[0]], on: true })).result.ok, true);
    await waitFor(async () => (await st(row)) === '1 of 3 on', TIMEOUT, 'kitchen: 1 of 3 on');
    assert.equal((await huey({ type: 'power', lightIds: ids, on: true })).result.ok, true);
    await waitFor(async () => (await st(row)) === 'All on', TIMEOUT, 'kitchen: All on');
    // the studio spot is unavailable: counts are over the lights that are online
    assert.match(await st('#roomList .rr[data-room="studio"]'), /^(All on|All off|\d+ of 1 on)$/);
    await p.context().close();
  });

  test('B2. the save sheet names the scene after its colours; editable; a duplicate gets " 2"', async () => {
    const p = await open(1440, 900);
    const all = await p.evaluate(() => window.__recv.find((m) => m.type === 'snapshot').lights.filter((l) => !l.members).map((l) => l.id));
    const scenes0 = await p.evaluate(() => window.__recv.filter((m) => m.type === 'snapshot').at(-1).scenes.map((s) => s.id));
    const blue = ['light.kitchen_pendant_left', 'light.kitchen_pendant_right'];
    assert.equal((await huey({ type: 'power', lightIds: all.filter((i) => !blue.includes(i)), on: false })).result.ok, true);
    assert.equal((await huey({ type: 'set', lightIds: blue, hs: [235, 90], brightness: 80 })).result.ok, true);
    await waitFor(async () => {
      const ls = await Promise.all(all.map((i) => srvLight(p, i)));
      return ls.every((l) => !l || !l.available || (blue.includes(l.id) ? l.on && Math.abs((l.hs?.[0] ?? 0) - 235) < 2 : !l.on));
    }, TIMEOUT, 'the house: two deep blue pendants, the rest off');
    const name = () => p.$eval('#recN', (e) => e.value);
    await p.click('#saveB');
    await waitFor(() => p.$eval('#saveSheet', (e) => e.classList.contains('open')), 3000, 'save sheet open');
    assert.equal(await name(), 'Deep blue');
    await p.click('#recGo');
    await waitFor(() => p.evaluate(() => window.__recv.some((m) => m.type === 'snapshot' && m.scenes.some((s) => s.id === 'scene.deep_blue'))), TIMEOUT, 'scene.deep_blue saved');
    await p.waitForTimeout(300);
    await p.click('#saveB');
    assert.equal(await name(), 'Deep blue 2', 'a duplicate is numbered');
    await p.fill('#recN', 'Blue hour');
    await p.click('#recGo');
    const saves = (await sent(p, 'sceneSave')).map((m) => m.name);
    assert.deepEqual(saves, ['Deep blue', 'Blue hour'], 'the edited name is the one saved');
    const scenes1 = await p.evaluate(() => window.__recv.filter((m) => m.type === 'snapshot').at(-1).scenes.map((s) => s.id));
    for (const id of scenes0) assert.ok(scenes1.includes(id), `existing scene ${id} kept`);
    await p.context().close();
  });
});
