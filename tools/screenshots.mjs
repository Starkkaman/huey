#!/usr/bin/env node
// Captures the README screenshots from the dev stack (fake HA = the invented "Demo House"; never a real house):
//   docs/screenshots/phone.png (390x844 @1.5x), kiosk.png (1024x768), desktop.png (1280x800),
//   wizard.png (390x844 @1.5x, setup step 2), effects.png (390x844 @1.5x, Effects pop-up).
// Run: pw-node tools/screenshots.mjs   (Playwright from pw-node's NODE_PATH; needs `npm ci` first).
// Every PNG should stay ≤ 300 KB: colour channels are rounded to 6 bits (invisible on these flat UIs) and the file is
// re-encoded at full deflate; the script fails when one is still too big.
/* global document, localStorage, innerWidth */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startStack } from '../test/ui/stack.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const WS = require('ws');
const { PNG } = require('pngjs');
const OUT = path.join(root, 'docs/screenshots');
const MAX = 300 * 1024;

/** Sends one message to the Huey server and waits for its result. */
async function huey(stack, msg) {
  const s = new WS(`ws://127.0.0.1:${stack.ports.server}/api/ws`);
  try {
    return await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('no answer from the server')), 5000);
      s.on('message', (d) => {
        const m = JSON.parse(String(d));
        if (m.type === 'hello') s.send(JSON.stringify({ ...msg, id: 1 }));
        if (m.type === 'result' && m.id === 1) { clearTimeout(t); res(m); }
      });
      s.on('error', rej);
    });
  } finally { s.close(); }
}

const stack = await startStack({ base: Number(process.env.HUEY_SHOTS_PORT_BASE ?? 19000) });
const browser = await chromium.launch();
mkdirSync(OUT, { recursive: true });
let failed = false;

async function open({ w, h, scale = 1, theme = 'day' }) {
  await huey(stack, { type: 'settings', patch: { theme } }); // the theme lives in the server settings
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: scale, colorScheme: theme === 'night' ? 'dark' : 'light' });
  await ctx.addInitScript((t) => localStorage.setItem('huey.theme', t), theme);
  const p = await ctx.newPage();
  await p.goto(stack.url);
  await p.waitForSelector('.rcard[data-room="kitchen"], .rr[data-room="kitchen"]', { state: 'attached' });
  await p.evaluate(() => document.fonts.ready);
  await p.waitForTimeout(600);
  return p;
}
async function save(p, name) {
  const file = path.join(OUT, `${name}.png`);
  const png = PNG.sync.read(await p.screenshot());
  const d = png.data;
  for (let i = 0; i < d.length; i++) if ((i & 3) !== 3) d[i] = Math.min(255, Math.round(d[i] / 4) * 4);
  const buf = PNG.sync.write(png, { colorType: 2, deflateLevel: 9 });
  writeFileSync(file, buf);
  const kb = Math.round(buf.length / 1024);
  console.log(`${name}.png ${kb} KB`);
  if (kb * 1024 > MAX) { console.warn(`  ${name}.png is over 300 KB`); failed = true; }
  await p.context().close();
}
const wide = (p) => p.evaluate(() => innerWidth >= 900);
async function pickRoom(p, id) {
  if (await wide(p)) await p.click(`.rr[data-room="${id}"] .rr-main`);
  else await p.click(`#roomGrid .rcard[data-room="${id}"] .rn`);
  await p.waitForTimeout(250);
}
async function harmony(p, key) {
  await p.click(`#harmBtns .hb[data-m="${key}"]`); await p.waitForTimeout(500);
}

try {
  // The wizard first (fresh data shows it), then mark setup done for the rest.
  {
    const p = await open({ w: 390, h: 844, scale: 1.5 });
    await p.waitForSelector('#wz:not([hidden])');
    await p.click('#wzNext'); await p.waitForTimeout(500); // step 2: your lights
    await save(p, 'wizard');
  }
  await huey(stack, { type: 'settings', patch: { wizardDone: true } });

  {
    const p = await open({ w: 390, h: 844, scale: 1.5 });
    await pickRoom(p, 'living_room'); await pickRoom(p, 'kitchen');
    await harmony(p, 'triad');
    await save(p, 'phone');
  }
  {
    const p = await open({ w: 1024, h: 768, theme: 'night' });
    await pickRoom(p, 'living_room');
    await harmony(p, 'ana');
    await save(p, 'kiosk');
  }
  {
    const p = await open({ w: 1280, h: 800 });
    await pickRoom(p, 'kitchen'); await pickRoom(p, 'studio');
    await harmony(p, 'comp');
    await save(p, 'desktop');
  }
  {
    const p = await open({ w: 390, h: 844, scale: 1.5, theme: 'night' });
    await pickRoom(p, 'bedroom');
    await p.click('#fxK'); await p.waitForTimeout(600);
    await save(p, 'effects');
  }
} finally {
  await browser.close();
  await stack.stop();
}
if (failed) process.exitCode = 1;
