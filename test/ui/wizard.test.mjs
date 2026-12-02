// UI tests for the setup wizard and the Settings sheet, against the dev stack (fake HA "Demo House" + Huey server +
// Vite) in Chromium. Run: pw-node --test test/ui/wizard.test.mjs. Outgoing websocket messages are recorded in the
// page (window.__sent, a spy on WebSocket.prototype.send), so messages dropped by preview mode never show up there.
// Set HUEY_UI_SHOTS=<dir> to save screenshots of the welcome, lights, try-it and settings screens.
/* global document, window, getComputedStyle, localStorage, innerWidth */
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { startStack } from './stack.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const WS = require('ws');
let stack, browser;
const errors = [];
const SHOTS = process.env.HUEY_UI_SHOTS;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 5000, what = 'condition') {
  const t0 = Date.now();
  for (;;) {
    const v = await fn(); if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}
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
const settings = async () => (await huey()).hello.settings;
/** The fake HA's states. */
async function haStates() {
  const s = new WS(`ws://127.0.0.1:${stack.ports.ha}/api/websocket`);
  try {
    return await new Promise((res) => s.on('message', (d) => {
      const m = JSON.parse(String(d));
      if (m.type === 'auth_required') s.send(JSON.stringify({ type: 'auth', access_token: stack.token }));
      else if (m.type === 'auth_ok') s.send(JSON.stringify({ id: 1, type: 'get_states' }));
      else if (m.type === 'result') res(new Map(m.result.map((x) => [x.entity_id, x])));
    }));
  } finally { s.close(); }
}
const hueOf = (st, id) => st.get(id)?.attributes.hs_color?.[0];
const hueD = (a, b) => Math.abs(((((a - b) % 360) + 540) % 360) - 180);

before(async () => {
  stack = await startStack({ base: Number(process.env.HUEY_UI_WIZ_PORT_BASE ?? 18600) });
  browser = await chromium.launch();
  assert.equal((await huey({ type: 'settings', patch: { theme: 'night' } })).result.ok, true, 'night theme for the run');
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
});
after(async () => { await browser?.close(); await stack?.stop(); });

async function open(w = 390, h = 844) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: 'dark' });
  await ctx.addInitScript(() => {
    localStorage.setItem('huey.theme', 'night');
    window.__sent = [];
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (d) { try { window.__sent.push(JSON.parse(d)); } catch { /* not json */ } return send.call(this, d); };
  });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(stack.url);
  await page.waitForSelector('.rcard[data-room="kitchen"]', { state: 'attached' });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
  return page;
}
const reload = async (p) => { await p.reload(); await p.waitForSelector('.rcard[data-room="kitchen"]', { state: 'attached' }); await p.waitForTimeout(400); };
const shot = async (p, name) => { if (SHOTS) await p.screenshot({ path: path.join(SHOTS, `wizard-${name}.png`) }); };
const sent = (p, type) => p.evaluate((t) => window.__sent.filter((m) => m.type === t), type);
const wizOpen = (p) => p.$eval('#wz', (e) => !e.hidden);
const stepText = (p) => p.$eval('#wzOf', (e) => e.textContent);
const audit = (p) => p.evaluate(() => {
  const vis = (e) => { const r = e.getBoundingClientRect(), cs = getComputedStyle(e); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && +cs.opacity > 0 && !e.closest('[hidden],.sheet:not(.open),.menu:not(.open),.utoast:not(.show)'); };
  const small = [...document.querySelectorAll('body *')].filter((e) => vis(e) && [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) && parseFloat(getComputedStyle(e).fontSize) < 12)
    .map((e) => e.className || e.tagName);
  const tiny = [...document.querySelectorAll('button, [role=checkbox], [role=switch], input, a')].filter((e) => vis(e) && !e.classList.contains('hit')).map((e) => [e, e.getBoundingClientRect()])
    .filter(([, r]) => r.width < 44 || r.height < 44).map(([e, r]) => `${e.id || e.className || e.tagName} ${Math.round(r.width)}x${Math.round(r.height)}`);
  const over = [...document.querySelectorAll('#wz *, #setSheet *')].filter(vis).filter((e) => e.getBoundingClientRect().right > innerWidth + 0.5).map((e) => e.className || e.tagName);
  return { small, tiny, over, sw: document.documentElement.scrollWidth, iw: innerWidth };
});
async function noProblems(p, where) {
  const a = await audit(p);
  assert.ok(a.sw <= a.iw, `${where}: no horizontal overflow (${a.sw})`);
  assert.deepEqual(a.over, [], `${where}: nothing past the right edge`);
  assert.deepEqual(a.small, [], `${where}: text ≥ 12px`);
  assert.deepEqual(a.tiny, [], `${where}: targets ≥ 44px`);
}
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
async function spin(p, deg = 60) {
  const g = await ringSpot(p);
  await p.mouse.move(...g.at(g.a)); await p.mouse.down();
  for (let k = 1; k <= 20; k++) { await p.mouse.move(...g.at(g.a + (k * deg) / 20)); await p.waitForTimeout(16); }
  await p.mouse.up(); await p.waitForTimeout(300);
}
/** Open the wizard's step n (1..5) in this tab. */
async function toStep(p, n) {
  await waitFor(() => wizOpen(p), 3000, 'the wizard');
  for (let i = 0; i < 5 && !new RegExp(`Step ${n} of 5`).test(await stepText(p)); i++) await p.click('#wzNext');
  assert.match(await stepText(p), new RegExp(`Step ${n} of 5`));
}
const isStrip = (p) => p.$eval('#roomGrid .bd[data-l="light.tv_strip"]', (e) => e.classList.contains('strip')); // strips need a driver with stops
const KITCHEN = ['light.kitchen_pendant_left', 'light.kitchen_pendant_right'];

describe('Huey setup wizard and settings', () => {
  test('1. first run shows the wizard; Skip works', async () => {
    assert.equal((await settings()).wizardDone, false, 'fresh data: setup not done');
    const p = await open();
    await waitFor(() => wizOpen(p), 3000, 'the wizard');
    assert.match(await stepText(p), /Step 1 of 5/);
    assert.equal(await p.$eval('.wz-title', (e) => e.textContent), 'Huey');
    assert.equal(await p.$$eval('.wz-dots i', (es) => es.length), 5);
    await noProblems(p, 'welcome');
    await shot(p, 'welcome');
    await p.click('#wzSkip');
    assert.equal(await wizOpen(p), false, 'Skip closes it');
    assert.equal((await sent(p, 'wizardDone')).length, 1, 'Skip sends wizardDone');
    await waitFor(async () => (await settings()).wizardDone, 3000, 'wizardDone on the server');
    await reload(p);
    assert.equal(await wizOpen(p), false, 'not shown again');
    await p.context().close();
  });

  test('2. step 2: hiding a light hides it in the app; strips and groups are tagged; the step survives a reload', async () => {
    assert.equal((await huey({ type: 'settings', patch: { wizardDone: false } })).result.ok, true);
    const p = await open();
    await waitFor(() => wizOpen(p), 3000, 'the wizard');
    await p.click('#wzNext');
    assert.match(await stepText(p), /Step 2 of 5/);
    const tagOf = (id) => p.$eval(`#wz input[data-id="${id}"]`, (e) => [...e.closest('.brow').querySelectorAll('.tag')].map((t) => t.textContent).join(','));
    assert.equal(await tagOf('light.tv_strip'), (await isStrip(p)) ? 'Strip' : '');
    assert.equal(await tagOf('light.living_room_lamps'), 'Group');
    assert.equal(await tagOf('light.kitchen_counter'), '');
    assert.equal(await p.$$eval('#wz input[type=checkbox]', (es) => es.every((e) => e.checked)), true, 'all lights on by default');
    assert.match(await p.$eval('.wz-help', (e) => e.textContent), /Missing a light, or a pixel strip Huey doesn't know\? See Drivers in Settings\./);
    await noProblems(p, 'lights');
    await shot(p, 'lights');
    const dots = () => p.$$eval('.rcard[data-room="kitchen"] .bd', (es) => es.map((e) => e.dataset.l));
    assert.ok((await dots()).includes('light.kitchen_counter'));
    await p.click('#wz .brow:has(input[data-id="light.kitchen_counter"])');
    await waitFor(async () => (await settings()).hiddenLights.includes('light.kitchen_counter'), 3000, 'hiddenLights on the server');
    await waitFor(async () => !(await dots()).includes('light.kitchen_counter'), 3000, 'the light to leave the app');
    // a room switch takes the whole room out, and back
    const bed = '#wz .wzr:has(input[data-id="light.bedroom_ceiling"]) .swb';
    await p.click(bed);
    await waitFor(async () => (await settings()).hiddenLights.includes('light.bedroom_ceiling'), 3000, 'the bedroom hidden');
    await p.click(bed);
    await waitFor(async () => !(await settings()).hiddenLights.includes('light.bedroom_ceiling'), 3000, 'the bedroom back');
    await reload(p);
    await waitFor(() => wizOpen(p), 3000, 'the wizard after a reload');
    assert.match(await stepText(p), /Step 2 of 5/, 'same step after a reload');
    assert.equal(await p.$eval('#wz input[data-id="light.kitchen_counter"]', (e) => e.checked), false);
    await p.click('#wz .brow:has(input[data-id="light.kitchen_counter"])');
    await waitFor(async () => !(await settings()).hiddenLights.includes('light.kitchen_counter'), 3000, 'the light back');
    await waitFor(async () => (await dots()).includes('light.kitchen_counter'), 3000, 'the light back in the app');
    await p.context().close();
  });

  test('3. step 3: the icon choice persists', async () => {
    const p = await open();
    await toStep(p, 3);
    const tile = '.fxt[data-id="light.kitchen_counter"]';
    await p.click(`${tile} .fxt-m`);
    assert.equal(await p.$$eval('#wz .icrow .icb', (es) => es.length), 8, 'eight icons to pick from');
    await noProblems(p, 'fixtures');
    await p.click('#wz .icrow .icb[data-k="spot"]');
    await waitFor(async () => (await settings()).lightIcons['light.kitchen_counter'] === 'spot', 3000, 'lightIcons on the server');
    // tap cycles to the next icon
    const before = await p.$eval('.fxt[data-id="light.kitchen_pendant_left"] .fxt-n span', (e) => e.textContent);
    await p.click('.fxt[data-id="light.kitchen_pendant_left"] .fxt-i');
    await waitFor(async () => !!(await settings()).lightIcons['light.kitchen_pendant_left'], 3000, 'the cycled icon on the server');
    assert.notEqual(await p.$eval('.fxt[data-id="light.kitchen_pendant_left"] .fxt-n span', (e) => e.textContent), before);
    await p.click('#wzIcons');
    await waitFor(async () => (await settings()).icons === true, 3000, 'icons on');
    await reload(p);
    assert.match(await stepText(p), /Step 3 of 5/);
    assert.match(await p.$eval(`${tile} .fxt-n span`, (e) => e.textContent), /Spot$/, 'still Spot after a reload');
    await p.context().close();
  });

  test('4. Try it: preview sends nothing and leaves the lights alone; "Use my real lights" changes them', async () => {
    const p = await open();
    await toStep(p, 4);
    assert.equal(await p.$eval('#wzReal', (e) => e.getAttribute('aria-checked')), 'false', 'real lights off by default');
    assert.equal(await p.isVisible('#wzPill'), true, 'the preview pill');
    assert.match(await p.$eval('.wz-tipt p', (e) => e.textContent), /room card/);
    await p.click('#roomGrid .rcard[data-room="kitchen"] .rn');
    await waitFor(async () => /Drag a dot/.test(await p.$eval('.wz-tipt p', (e) => e.textContent)), 2000, 'the next coach mark');
    await p.click('#wzTipN');
    assert.match(await p.$eval('.wz-tipt p', (e) => e.textContent), /white centre/, 'Next tip moves on');
    await p.click('#wzTipN');
    assert.match(await p.$eval('.wz-tipt p', (e) => e.textContent), /spin/);
    const st0 = await haStates();
    await p.evaluate(() => (window.__sent.length = 0));
    await spin(p, 70);
    await waitFor(async () => /harmony/.test(await p.$eval('.wz-tipt p', (e) => e.textContent)), 2000, 'the spin to count as done');
    assert.deepEqual([...await sent(p, 'set'), ...await sent(p, 'setMany')], [], 'nothing sent in preview');
    await noProblems(p, 'try it');
    await shot(p, 'tryit');
    await p.waitForTimeout(800);
    const st1 = await haStates();
    for (const id of KITCHEN) assert.equal(hueOf(st1, id), hueOf(st0, id), `${id} unchanged in fake HA`);
    // real lights on: the same drag reaches the house
    await p.click('#wzReal');
    assert.equal(await p.isVisible('#wzPill'), false, 'no pill with real lights');
    await p.waitForTimeout(1800); // the preview's predictions settle back to the real state
    await spin(p, 70);
    const frames = await sent(p, 'setMany');
    assert.ok(frames.length > 0, 'setMany sent with real lights');
    await waitFor(async () => { const st = await haStates(); return KITCHEN.every((id) => hueD(hueOf(st, id), hueOf(st0, id)) > 20); }, 6000, 'fake HA to follow');
    await p.context().close();
  });

  test('5. Done sends wizardDone; a reload does not show the wizard', async () => {
    const p = await open();
    await toStep(p, 5);
    assert.equal(await p.$$eval('.wz-tips li', (es) => es.length), 3, 'three tips');
    await noProblems(p, 'done');
    assert.equal(await p.$eval('#wzNext', (e) => e.textContent), 'Start');
    await p.click('#wzNext');
    assert.equal(await wizOpen(p), false);
    assert.equal((await sent(p, 'wizardDone')).length, 1, 'Start sends wizardDone');
    await waitFor(async () => (await settings()).wizardDone, 3000, 'wizardDone on the server');
    await reload(p);
    assert.equal(await wizOpen(p), false, 'no wizard after a reload');
    await p.context().close();
  });

  test('6. Settings: Test sends `test` and shows a toast; Run setup again opens the wizard', async () => {
    const p = await open();
    await p.click('#dotsB'); await p.click('#settingsB');
    await p.waitForSelector('#setSheet.open');
    const row = '#setSheet .slt[data-id="light.kitchen_pendant_left"]';
    assert.match(await p.$eval(`${row} .m2`, (e) => e.textContent), /Colour/);
    assert.match(await p.$eval(`${row} .m1`, (e) => e.textContent), /Kitchen · ha-light · Bulb/);
    if (await isStrip(p)) assert.match(await p.$eval('#setSheet .slt[data-id="light.tv_strip"] .m2', (e) => e.textContent), /Strip up to \d/);
    assert.match(await p.$eval('#setSheet .slt[data-id="light.living_room_lamps"] .m1', (e) => e.textContent), /Group/);
    await p.click(`${row} .tst`);
    const t = await sent(p, 'test');
    assert.equal(t.length, 1); assert.equal(t[0].lightId, 'light.kitchen_pendant_left');
    await waitFor(() => p.$eval('.toast', (e) => e.classList.contains('show') && /blinked/.test(e.textContent)).catch(() => false), 4000, 'the test toast');
    await noProblems(p, 'settings');
    await p.click('#setSheet #sSetup');
    await waitFor(() => wizOpen(p), 2000, 'the wizard from Settings');
    assert.match(await stepText(p), /Step 1 of 5/);
    await p.click('#wzSkip');
    await p.context().close();
  });

  test('7. Settings: reordering rooms persists; a desktop gets a right-hand panel', async () => {
    const p = await open(1000, 700);
    await p.click('#dotsB'); await p.click('#settingsB');
    await p.waitForSelector('#setSheet.open');
    await p.waitForTimeout(350);
    const sb = await p.$eval('#setSheet', (e) => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right }; });
    assert.ok(sb.left > 400 && sb.right > 960, `a right-hand panel (${sb.left}..${sb.right})`);
    await shot(p, 'settings');
    const order = () => p.$$eval('#sRooms .sroom', (es) => es.map((e) => e.dataset.room));
    const o0 = await order();
    await p.click(`#sRooms .sroom[data-room="${o0[0]}"] .dn`);
    const want = [o0[1], o0[0], ...o0.slice(2)];
    await waitFor(async () => JSON.stringify((await settings()).roomOrder) === JSON.stringify(want), 3000, 'roomOrder on the server');
    // drag the last room to the top by its handle
    await p.$eval('#sRooms', (e) => e.scrollIntoView({ block: 'center' }));
    const last = want.at(-1), gb = await p.$eval(`#sRooms .sroom[data-room="${last}"] .grip`, (e) => { const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; });
    const top = await p.$eval('#sRooms .sroom', (e) => e.getBoundingClientRect().y);
    await p.mouse.move(...gb); await p.mouse.down();
    for (let k = 1; k <= 10; k++) await p.mouse.move(gb[0], gb[1] + ((top - 10 - gb[1]) * k) / 10);
    await p.mouse.up();
    const want2 = [last, ...want.slice(0, -1)];
    await waitFor(async () => JSON.stringify((await settings()).roomOrder) === JSON.stringify(want2), 3000, 'dragged order on the server');
    await reload(p);
    const rows = await p.$$eval('#roomList .rr', (es) => es.map((e) => e.dataset.room));
    assert.deepEqual(rows, want2.filter((id) => rows.includes(id)), 'the app shows the new order after a reload');
    await p.context().close();
  });

  test('8. no console errors', () => {
    assert.deepEqual(errors, [], 'no console errors');
  });
});
