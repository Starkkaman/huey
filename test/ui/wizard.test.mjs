// UI tests for the setup wizard and the Settings sheet, against the dev stack (fake HA "Demo House" + Huey server +
// Vite) in Chromium. Run: pw-node --test test/ui/wizard.test.mjs. Outgoing websocket messages are recorded in the
// page (window.__sent, a spy on WebSocket.prototype.send), so messages dropped by preview mode never show up there.
// Set HUEY_UI_SHOTS=<dir> to save screenshots of the welcome, lights, try-it and settings screens, HUEY_UI_ARTIFACTS=<dir>
// to save a screenshot of every open page when a test fails, HUEY_UI_TIMEOUT=<ms> for the wait budget (default 15 s)
// and HUEY_UI_SLOW=1 to throttle the page's CPU 4x (reproduces slow CI runners). Every test starts from reset settings.
/* global document, window, getComputedStyle, localStorage, sessionStorage, innerWidth */
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { slowDown, startStack, TIMEOUT as T } from './stack.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const WS = require('ws');
let stack, browser;
const errors = [];
const SHOTS = process.env.HUEY_UI_SHOTS, ARTIFACTS = process.env.HUEY_UI_ARTIFACTS;
const contexts = new Set(); // open browser contexts: closed after each test, screenshotted when one fails

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = T, what = 'condition') {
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
      const out = {}; const t = setTimeout(() => rej(new Error('no answer from the server')), T);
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
/** Every test starts from the same settings: nothing hidden, no icons, setup not done. */
async function resetSettings() {
  const icons = Object.fromEntries(Object.keys((await settings()).lightIcons ?? {}).map((k) => [k, null]));
  const r = await huey({ type: 'settings', patch: { hiddenLights: [], hiddenRooms: [], lightIcons: icons, icons: false, wizardDone: false } });
  assert.equal(r.result.ok, true, 'settings reset');
}
/** The fake HA's states. */
async function haStates() {
  const s = new WS(`ws://127.0.0.1:${stack.ports.ha}/api/websocket`);
  try {
    return await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('no states from fake HA')), T); // a lost message fails, never hangs
      s.once('error', (e) => { clearTimeout(t); rej(e); });
      s.on('message', (d) => {
        const m = JSON.parse(String(d));
        if (m.type === 'auth_required') s.send(JSON.stringify({ type: 'auth', access_token: stack.token }));
        else if (m.type === 'auth_ok') s.send(JSON.stringify({ id: 1, type: 'get_states' }));
        else if (m.type === 'result') { clearTimeout(t); res(new Map(m.result.map((x) => [x.entity_id, x]))); }
      });
    });
  } finally { s.close(); }
}
const hueOf = (st, id) => st.get(id)?.attributes.hs_color?.[0];
const hueD = (a, b) => Math.abs(((((a - b) % 360) + 540) % 360) - 180);

before(async () => {
  const ui = process.env.HUEY_UI_PORT_BASE; // ui.test.mjs uses that base; its ports end at base + 173
  stack = await startStack({ base: Number(process.env.HUEY_UI_WIZ_PORT_BASE ?? (ui ? Number(ui) + 100 : 18600)) });
  browser = await chromium.launch();
  assert.equal((await huey({ type: 'settings', patch: { theme: 'night' } })).result.ok, true, 'night theme for the run');
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
});
after(async () => { await browser?.close(); await stack?.stop(); });
beforeEach(resetSettings);
afterEach(async () => { for (const c of contexts) await c.close().catch(() => {}); contexts.clear(); });
/** A test that saves a screenshot of every open page on failure (HUEY_UI_ARTIFACTS). */
const it = (name, fn) => test(name, async () => {
  try { await fn(); } catch (e) {
    if (ARTIFACTS) {
      mkdirSync(ARTIFACTS, { recursive: true });
      let i = 0;
      for (const c of contexts) for (const pg of c.pages()) await pg.screenshot({ path: path.join(ARTIFACTS, `wizard-${name.split('.')[0]}-${i++}.png`) }).catch(() => {});
    }
    throw e;
  }
});

async function open(w = 390, h = 844) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: 'dark' });
  contexts.add(ctx); ctx.on('close', () => contexts.delete(ctx));
  ctx.setDefaultTimeout(T);
  await ctx.addInitScript(() => {
    // a clean tab: no wizard step left in sessionStorage (only on the first load: reloads must keep the step)
    if (!sessionStorage.getItem('huey.test')) { sessionStorage.clear(); sessionStorage.setItem('huey.test', '1'); }
    localStorage.setItem('huey.theme', 'night');
    window.__sent = [];
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (d) { try { window.__sent.push(JSON.parse(d)); } catch { /* not json */ } return send.call(this, d); };
  });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  await slowDown(page);
  await page.goto(stack.url);
  await page.waitForSelector('.rcard[data-room="kitchen"]', { state: 'attached' }); // the snapshot, after the hello
  await page.evaluate(() => document.fonts.ready);
  return page;
}
const reload = async (p) => { await p.reload(); await p.waitForSelector('.rcard[data-room="kitchen"]', { state: 'attached' }); await p.evaluate(() => document.fonts.ready); };
const shot = async (p, name) => { if (SHOTS) await p.screenshot({ path: path.join(SHOTS, `wizard-${name}.png`) }); };
const sent = (p, type) => p.evaluate((t) => window.__sent.filter((m) => m.type === t), type);
const wizOpen = (p) => p.$eval('#wz', (e) => !e.hidden);
const stepText = (p) => p.$eval('#wzOf', (e) => e.textContent);
const text = (p, sel) => p.$eval(sel, (e) => e.textContent).catch(() => '');
/** Wait until sel's text matches re (the DOM caught up with a click or a server broadcast). */
const waitText = (p, sel, re, what = `${sel} ~ ${re}`) => waitFor(async () => re.test(await text(p, sel)), T, what);
/** Wait until the element exists in this state (an attribute selector such as [aria-checked="false"]). */
const waitEl = (p, sel) => p.locator(sel).first().waitFor({ state: 'attached', timeout: T });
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
  await waitFor(() => wizOpen(p), T, 'the wizard');
  for (let i = 0; i < 5 && !new RegExp(`Step ${n} of 5`).test(await stepText(p)); i++) {
    const was = await stepText(p);
    await p.click('#wzNext');
    await waitFor(async () => (await stepText(p)) !== was, T, 'the next step');
  }
  assert.match(await stepText(p), new RegExp(`Step ${n} of 5`));
}
const isStrip = (p) => p.$eval('#roomGrid .bd[data-l="light.tv_strip"]', (e) => e.classList.contains('strip')); // strips need a driver with stops
const KITCHEN = ['light.kitchen_pendant_left', 'light.kitchen_pendant_right'];

describe('Huey setup wizard and settings', () => {
  it('1. first run shows the wizard; Skip works', async () => {
    assert.equal((await settings()).wizardDone, false, 'fresh data: setup not done');
    const p = await open();
    await waitFor(() => wizOpen(p), T, 'the wizard');
    assert.match(await stepText(p), /Step 1 of 5/);
    assert.equal(await p.$eval('.wz-title', (e) => e.textContent), 'Huey');
    assert.equal(await p.$$eval('.wz-dots i', (es) => es.length), 5);
    await noProblems(p, 'welcome');
    await shot(p, 'welcome');
    await p.click('#wzSkip');
    assert.equal(await wizOpen(p), false, 'Skip closes it');
    assert.equal((await sent(p, 'wizardDone')).length, 1, 'Skip sends wizardDone');
    await waitFor(async () => (await settings()).wizardDone, T, 'wizardDone on the server');
    await reload(p);
    assert.equal(await wizOpen(p), false, 'not shown again');
    await p.context().close();
  });

  it('2. step 2: hiding a light hides it in the app; strips and groups are tagged; the step survives a reload', async () => {
    const p = await open();
    await toStep(p, 2);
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
    const counter = '#wz input[data-id="light.kitchen_counter"]';
    await p.click('#wz .brow:has(input[data-id="light.kitchen_counter"])');
    await waitFor(async () => (await settings()).hiddenLights.includes('light.kitchen_counter'), T, 'hiddenLights on the server');
    await waitEl(p, `${counter}:not(:checked)`);
    await waitFor(async () => !(await dots()).includes('light.kitchen_counter'), T, 'the light to leave the app');
    // a room switch takes the whole room out, and back. The switch's next action is fixed when step 2 renders, and
    // it re-renders on the server's `settings` broadcast: click again only once the DOM shows the room as hidden
    // (on a slow runner the second click used to land first and hide the room again).
    const bed = '#wz .wzr:has(input[data-id="light.bedroom_ceiling"]) .swb';
    await p.click(bed);
    await waitFor(async () => (await settings()).hiddenLights.includes('light.bedroom_ceiling'), T, 'the bedroom hidden');
    await waitEl(p, `${bed}[aria-checked="false"]`);
    await p.click(bed);
    await waitFor(async () => !(await settings()).hiddenLights.includes('light.bedroom_ceiling'), T, 'the bedroom back');
    await waitEl(p, `${bed}[aria-checked="true"]`);
    await reload(p);
    await waitFor(() => wizOpen(p), T, 'the wizard after a reload');
    assert.match(await stepText(p), /Step 2 of 5/, 'same step after a reload');
    assert.equal(await p.$eval(counter, (e) => e.checked), false);
    await p.click('#wz .brow:has(input[data-id="light.kitchen_counter"])');
    await waitFor(async () => !(await settings()).hiddenLights.includes('light.kitchen_counter'), T, 'the light back');
    await waitEl(p, `${counter}:checked`);
    await waitFor(async () => (await dots()).includes('light.kitchen_counter'), T, 'the light back in the app');
    await p.context().close();
  });

  it('3. step 3: the icon choice persists', async () => {
    const p = await open();
    await toStep(p, 3);
    const tile = '.fxt[data-id="light.kitchen_counter"]';
    await p.click(`${tile} .fxt-m`);
    await waitEl(p, '#wz .icrow .icb');
    assert.equal(await p.$$eval('#wz .icrow .icb', (es) => es.length), 8, 'eight icons to pick from');
    await noProblems(p, 'fixtures');
    await p.click('#wz .icrow .icb[data-k="spot"]');
    await waitFor(async () => (await settings()).lightIcons['light.kitchen_counter'] === 'spot', T, 'lightIcons on the server');
    await waitText(p, `${tile} .fxt-n span`, /Spot$/, 'Spot on the tile');
    // tap cycles to the next icon
    const before = await p.$eval('.fxt[data-id="light.kitchen_pendant_left"] .fxt-n span', (e) => e.textContent);
    await p.click('.fxt[data-id="light.kitchen_pendant_left"] .fxt-i');
    await waitFor(async () => !!(await settings()).lightIcons['light.kitchen_pendant_left'], T, 'the cycled icon on the server');
    await waitFor(async () => (await text(p, '.fxt[data-id="light.kitchen_pendant_left"] .fxt-n span')) !== before, T, 'the cycled icon on the tile');
    await p.click('#wzIcons');
    await waitFor(async () => (await settings()).icons === true, T, 'icons on');
    await reload(p);
    await waitText(p, '#wzOf', /Step 3 of 5/, 'step 3 after a reload');
    await waitText(p, `${tile} .fxt-n span`, /Spot$/, 'still Spot after a reload');
    await p.context().close();
  });

  it('4. Try it: preview sends nothing and leaves the lights alone; "Use my real lights" changes them', async () => {
    const p = await open();
    await toStep(p, 4);
    assert.equal(await p.$eval('#wzReal', (e) => e.getAttribute('aria-checked')), 'false', 'real lights off by default');
    assert.equal(await p.isVisible('#wzPill'), true, 'the preview pill');
    assert.match(await p.$eval('.wz-tipt p', (e) => e.textContent), /room card/);
    await p.click('#roomGrid .rcard[data-room="kitchen"] .rn');
    await waitFor(async () => /Drag a dot/.test(await p.$eval('.wz-tipt p', (e) => e.textContent)), T, 'the next coach mark');
    await p.click('#wzTipN');
    await waitText(p, '.wz-tipt p', /white centre/, 'Next tip moves on');
    await p.click('#wzTipN');
    await waitText(p, '.wz-tipt p', /spin/, 'the spin tip');
    const st0 = await haStates();
    await p.evaluate(() => (window.__sent.length = 0));
    await spin(p, 70);
    await waitFor(async () => /harmony/.test(await p.$eval('.wz-tipt p', (e) => e.textContent)), T, 'the spin to count as done');
    assert.deepEqual([...await sent(p, 'set'), ...await sent(p, 'setMany')], [], 'nothing sent in preview');
    await noProblems(p, 'try it');
    await shot(p, 'tryit');
    await p.waitForTimeout(800); // a negative check: give a stray send time to reach fake HA
    const st1 = await haStates();
    for (const id of KITCHEN) assert.equal(hueOf(st1, id), hueOf(st0, id), `${id} unchanged in fake HA`);
    // real lights on: the same drag reaches the house
    await p.click('#wzReal');
    assert.equal(await p.isVisible('#wzPill'), false, 'no pill with real lights');
    await p.waitForTimeout(1800); // the preview's predictions settle back to the real state
    await spin(p, 70);
    await waitFor(async () => (await sent(p, 'setMany')).length > 0, T, 'setMany sent with real lights');
    await waitFor(async () => { const st = await haStates(); return KITCHEN.every((id) => hueD(hueOf(st, id), hueOf(st0, id)) > 20); }, T, 'fake HA to follow');
    await p.context().close();
  });

  it('5. Done sends wizardDone; a reload does not show the wizard', async () => {
    const p = await open();
    await toStep(p, 5);
    assert.equal(await p.$$eval('.wz-tips li', (es) => es.length), 3, 'three tips');
    await noProblems(p, 'done');
    assert.equal(await p.$eval('#wzNext', (e) => e.textContent), 'Start');
    await p.click('#wzNext');
    assert.equal(await wizOpen(p), false);
    assert.equal((await sent(p, 'wizardDone')).length, 1, 'Start sends wizardDone');
    await waitFor(async () => (await settings()).wizardDone, T, 'wizardDone on the server');
    await reload(p);
    assert.equal(await wizOpen(p), false, 'no wizard after a reload');
    await p.context().close();
  });

  it('6. Settings: Test sends `test` and shows a toast; Run setup again opens the wizard', async () => {
    assert.equal((await huey({ type: 'wizardDone' })).result.ok, true, 'setup done: no wizard over the app');
    const p = await open();
    await p.click('#dotsB'); await p.click('#settingsB');
    await p.waitForSelector('#setSheet.open');
    const row = '#setSheet .slt[data-id="light.kitchen_pendant_left"]';
    assert.match(await p.$eval(`${row} .m2`, (e) => e.textContent), /Colour/);
    assert.match(await p.$eval(`${row} .m1`, (e) => e.textContent), /Kitchen · ha-light · Bulb/);
    if (await isStrip(p)) assert.match(await p.$eval('#setSheet .slt[data-id="light.tv_strip"] .m2', (e) => e.textContent), /Strip up to \d/);
    assert.match(await p.$eval('#setSheet .slt[data-id="light.living_room_lamps"] .m1', (e) => e.textContent), /Group/);
    await p.click(`${row} .tst`);
    const t = await waitFor(async () => { const m = await sent(p, 'test'); return m.length && m; }, T, 'the test message');
    assert.equal(t.length, 1); assert.equal(t[0].lightId, 'light.kitchen_pendant_left');
    await waitFor(() => p.$eval('.toast', (e) => e.classList.contains('show') && /blinked/.test(e.textContent)).catch(() => false), T, 'the test toast');
    await noProblems(p, 'settings');
    await p.click('#setSheet #sSetup');
    await waitFor(() => wizOpen(p), T, 'the wizard from Settings');
    assert.match(await stepText(p), /Step 1 of 5/);
    await p.click('#wzSkip');
    await waitFor(async () => !(await wizOpen(p)), T, 'Skip closes it');
    await p.context().close();
  });

  it('7. Settings: reordering rooms persists; a desktop gets a right-hand panel', async () => {
    assert.equal((await huey({ type: 'wizardDone' })).result.ok, true, 'setup done: no wizard over the app');
    const p = await open(1000, 700);
    await p.click('#dotsB'); await p.click('#settingsB');
    await p.waitForSelector('#setSheet.open');
    // the sheet slides in: wait until its transition is over (two equal samples also match its closed, off-screen
    // place, 1010..1470 at 1000 px, which passed the panel check below before the slide had begun)
    const sb = await waitFor(() => p.$eval('#setSheet', (e) => {
      const r = e.getBoundingClientRect();
      return e.classList.contains('open') && !e.getAnimations().length && r.right <= innerWidth && { left: r.left, right: r.right };
    }), T, 'the sheet to settle');
    assert.ok(sb.left > 400 && sb.right > 960, `a right-hand panel (${sb.left}..${sb.right})`);
    await shot(p, 'settings');
    const order = () => p.$$eval('#sRooms .sroom', (es) => es.map((e) => e.dataset.room));
    const o0 = await order();
    await p.click(`#sRooms .sroom[data-room="${o0[0]}"] .dn`);
    const want = [o0[1], o0[0], ...o0.slice(2)];
    await waitFor(async () => JSON.stringify((await settings()).roomOrder) === JSON.stringify(want), T, 'roomOrder on the server');
    // drag the last room to the top by its handle: only once the sheet shows the new order and the handle is the
    // element under its own centre (an open sheet, no re-render or slide in between), so the press lands on it
    await waitFor(async () => JSON.stringify(await order()) === JSON.stringify(want), T, 'the sheet to show the new order');
    await p.$eval('#sRooms', (e) => e.scrollIntoView({ block: 'center' }));
    const last = want.at(-1);
    const gb = await waitFor(() => p.$eval(`#sRooms .sroom[data-room="${last}"] .grip`, (e) => {
      const r = e.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
      return document.querySelector('#setSheet.open') && e.contains(document.elementFromPoint(x, y)) && [x, y];
    }), T, 'the last room\'s handle under the pointer');
    const top = await p.$eval('#sRooms .sroom', (e) => e.getBoundingClientRect().y);
    await p.mouse.move(...gb); await p.mouse.down();
    for (let k = 1; k <= 10; k++) await p.mouse.move(gb[0], gb[1] + ((top - 10 - gb[1]) * k) / 10);
    await p.mouse.up();
    const want2 = [last, ...want.slice(0, -1)];
    // first the page's own patch (did the drop happen, and where?), then the server
    const orders = async () => (await sent(p, 'settings')).map((m) => m.patch?.roomOrder).filter(Boolean);
    await waitFor(async () => JSON.stringify((await orders()).at(-1)) === JSON.stringify(want2), T, 'the page to send the dragged order').catch(async (e) => {
      const open = await p.$eval('#setSheet', (s) => s.classList.contains('open'));
      throw new Error(`${e.message}: sent ${JSON.stringify(await orders())}, want ${JSON.stringify(want2)}, sheet open ${open}, rows ${JSON.stringify(await order())}`);
    });
    await waitFor(async () => JSON.stringify((await settings()).roomOrder) === JSON.stringify(want2), T, 'dragged order on the server');
    await reload(p);
    const rows = await p.$$eval('#roomList .rr', (es) => es.map((e) => e.dataset.room));
    assert.deepEqual(rows, want2.filter((id) => rows.includes(id)), 'the app shows the new order after a reload');
    await p.context().close();
  });

  for (const [w, h] of [[1440, 900], [1024, 768], [390, 844]]) {
    it(`7b. Try it at ${w}x${h}: an open room sheet sits above the ring and hint, the panel clear of it`, async () => {
      const p = await open(w, h);
      await toStep(p, 4);
      for (let i = 0; i < 3; i++) await p.click('#wzTipN');
      await waitText(p, '.wz-tipt p', /^Pick two rooms .* spin/, 'the spin tip says how to get two dots first');
      const hint = () => p.$eval('.whint', (e) => ({ shown: getComputedStyle(e).display !== 'none', sw: e.scrollWidth, cw: e.clientWidth, txt: e.textContent }));
      const h0 = await hint();
      assert.ok(h0.shown, 'the hint shows with nothing picked');
      assert.ok(h0.sw <= h0.cw, `the hint is not truncated (${h0.sw} > ${h0.cw})`);
      assert.equal(await p.$eval('#wzRing', (e) => e.hidden), false, 'the ring round the wheel');
      // the Kitchen sheet: the row's chevron on tablets, a long press on the card on phones
      if (await p.evaluate(() => document.body.classList.contains('tab'))) await p.click('#roomList .rr[data-room="kitchen"] .rr-more');
      else {
        const b = await p.$eval('#roomGrid .rcard[data-room="kitchen"] .rn', (e) => { e.scrollIntoView({ block: 'start' }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; });
        await p.mouse.move(...b); await p.mouse.down(); await p.waitForTimeout(800); await p.mouse.up();
      }
      await p.waitForSelector('#bulbSheet.open');
      let prev = ''; // the sheet slides in: wait until it stops moving
      await waitFor(async () => { const r = JSON.stringify(await p.$eval('#bulbSheet', (e) => e.getBoundingClientRect())); const same = r === prev; prev = r; return same; }, T, 'the sheet to settle');
      await p.waitForTimeout(100);
      const g = await p.evaluate(() => {
        const rect = (e) => e.getBoundingClientRect(), sh = document.querySelector('#bulbSheet'), sr = rect(sh);
        const meet = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
        const rows = [...sh.querySelectorAll('.brow')].map((r) => { const b = rect(r); const e = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2); return !!e && sh.contains(e); });
        const ring = document.querySelector('#wzRing'), card = document.querySelector('#wz .wz-card');
        const cardShown = getComputedStyle(card).visibility !== 'hidden';
        return { rows, ringOver: !ring.hidden && meet(rect(ring), sr), cardOver: cardShown && meet(rect(card), sr), cardShown };
      });
      assert.ok(g.rows.length >= 3 && g.rows.every(Boolean), `the sheet's rows are on top (${g.rows})`);
      assert.equal(g.ringOver, false, 'no ring over the sheet');
      assert.equal(g.cardOver, false, 'the tour panel does not overlap the sheet');
      assert.equal(g.cardShown, true, 'the tour panel found a free corner');
      assert.equal((await hint()).shown, false, 'no hint while the sheet is open');
      await p.click('#bDone');
      await waitFor(async () => (await hint()).shown && !(await p.$eval('#wzRing', (e) => e.hidden)), T, 'the ring and hint back');
      assert.equal(await p.$eval('#wz .wz-card', (e) => e.classList.contains('mini')), false, 'the full panel back');
      await p.context().close();
    });
  }

  it('8. no console errors', () => {
    assert.deepEqual(errors, [], 'no console errors');
  });
});
