// UI tests: the web app against the dev stack (fake HA "Demo House" + Huey server + Vite) in Chromium.
// Run: pw-node --test test/ui/   (Playwright comes from pw-node's NODE_PATH; never `playwright install`).
// Outgoing websocket messages are recorded in the page (window.__sent), so colour tests check what the client
// sends (setMany / stops) rather than fake-HA state.
/* global document, window, getComputedStyle, localStorage, innerHeight, innerWidth */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, before, describe, test } from 'node:test';
import { startStack } from './stack.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
let stack, browser;
const errors = [];

before(async () => {
  stack = await startStack({ base: Number(process.env.HUEY_UI_PORT_BASE ?? 18500) });
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); await stack?.stop(); });

async function open(w = 390, h = 844, theme = 'night') {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: 'dark' });
  await ctx.addInitScript((t) => {
    localStorage.setItem('huey.theme', t);
    window.__sent = [];
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (d) { try { window.__sent.push(Object.assign(JSON.parse(d), { at: performance.now() })); } catch { /* not json */ } return send.call(this, d); };
  }, theme);
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(stack.url);
  await page.waitForSelector('.rcard[data-room="kitchen"]', { state: 'attached' });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
  return page;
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
    assert.equal(await p.$$eval('.rcard[data-room="living_room"] .bd.strip', (es) => es.length), 1, 'the strip is a mini LED bar');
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

  test('4. a ring drag sends setMany that rotates every selected hue by the same angle', async () => {
    const p = await open();
    await pickRoom(p, 'kitchen'); await pickRoom(p, 'studio');
    await p.waitForTimeout(400);
    // a point on the ring far from every puck
    const g = await p.evaluate(() => {
      const w = document.querySelector('#wheel').getBoundingClientRect(), c = [w.x + w.width / 2, w.y + w.height / 2];
      const pk = [...document.querySelectorAll('.puck:not(.hide), .spk')].map((e) => { const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; });
      const R = (w.width / 2 - 34) * 0.8; let best = 0, bd = -1;
      for (let a = 0; a < 360; a += 5) { const x = c[0] + R * Math.cos(a * Math.PI / 180), y = c[1] + R * Math.sin(a * Math.PI / 180), d = Math.min(...pk.map((q) => Math.hypot(q[0] - x, q[1] - y))); if (d > bd) { bd = d; best = a; } }
      return { c, R, a: best };
    });
    const at = (deg) => [g.c[0] + g.R * Math.cos(deg * Math.PI / 180), g.c[1] + g.R * Math.sin(deg * Math.PI / 180)];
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
    await p.context().close();
  });

  test('5. a strip shows N pucks; Colours 1 makes it solid', async () => {
    const p = await open();
    await pickStrip(p);
    assert.equal(await p.$$eval('.spk', (es) => es.length), 3, 'three stops by default');
    for (const n of [5, 2, 1]) {
      await p.click('#nKey'); await p.click(`#nPop [data-n="${n}"]`); await p.waitForTimeout(100);
      assert.equal(await p.$$eval('.spk', (es) => es.length), n, `${n} stop pucks`);
      assert.equal(await p.$eval('#nVal', (e) => e.textContent), String(n));
    }
    const stops = await sent(p, 'stops');
    assert.equal(stops.at(-1).stops.length, 1, 'stops message with one colour');
    assert.equal(stops.at(-1).lightId, 'light.tv_strip');
    const grad = await p.$eval('#roomGrid .bd[data-l="light.tv_strip"]', (e) => e.style.getPropertyValue('--grad'));
    assert.ok(!grad.includes('gradient'), `solid strip (${grad})`);
    await p.context().close();
  });

  test('6. the Strip tab shows only with a strip picked', async () => {
    const p = await open();
    await pickRoom(p, 'kitchen');
    await p.click('#fxK');
    assert.equal(await p.isVisible('#fxTabs'), false, 'no tabs without a strip');
    await p.click('#fxSheet .sh-x');
    await pickStrip(p);
    await p.click('#fxK');
    assert.equal(await p.isVisible('#fxTabs'), true, 'tabs with the strip');
    await p.click('#tabS');
    assert.equal(await p.isVisible('#pStrip'), true);
    assert.equal(await p.isVisible('#pLights'), false);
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
    for (const [name, steps] of [['strip, 5 stops', async () => { await pickStrip(p); await p.click('#nKey'); await p.click('#nPop [data-n="5"]'); }],
      ['kitchen + studio + strip', async () => { await pickRoom(p, 'kitchen'); await pickRoom(p, 'studio'); await pickStrip(p); }]]) {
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
});
