#!/usr/bin/env node
// Draws the add-on icon and logo in Chromium (canvas), no third-party art:
//   huey/icon.png  128x128 — the mark: hue ring, cream centre, three pucks (a triad) in the house look
//   huey/logo.png  250x100 — the mark + "Huey" set in the bundled Jost font (SIL OFL)
// Run: pw-node tools/make-icons.mjs   (Playwright from pw-node's NODE_PATH, or any install with `playwright`)
/* global document */
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const font = `data:font/woff2;base64,${readFileSync(path.join(root, 'web/public/fonts/jost-var-latin.woff2')).toString('base64')}`;

const html = `<!doctype html><html><head><style>
@font-face{font-family:Jost;src:url(${font}) format('woff2');font-weight:100 900}
html,body{margin:0;background:transparent}
</style></head><body><canvas id="c"></canvas></body></html>`;

// Runs in the page: draws the mark centred at (cx, cy) with outer radius r.
function draw({ w, h, scale, marks, text }) {
  const c = document.getElementById('c');
  c.width = w * scale; c.height = h * scale;
  const g = c.getContext('2d');
  g.scale(scale, scale);
  const INK = '#19202e', CREAM = '#f9f7f2', GROUND = '#efebe2';
  const hsl = (deg) => `hsl(${deg} 92% 55%)`;
  for (const { cx, cy, r } of marks) {
    const ringW = r * 0.34;
    // soft drop shadow under the whole mark
    g.save(); g.shadowColor = 'rgba(25,32,46,.28)'; g.shadowBlur = r * 0.12; g.shadowOffsetY = r * 0.04;
    g.beginPath(); g.arc(cx, cy, r, 0, Math.PI * 2); g.fillStyle = CREAM; g.fill(); g.restore();
    // hue ring (red at the top, clockwise)
    const cg = g.createConicGradient(-Math.PI / 2, cx, cy);
    for (let i = 0; i <= 12; i++) cg.addColorStop(i / 12, hsl(i * 30));
    g.beginPath(); g.arc(cx, cy, r, 0, Math.PI * 2); g.arc(cx, cy, r - ringW, 0, Math.PI * 2, true);
    g.fillStyle = cg; g.fill('evenodd');
    // cream centre with a faint warm-to-cool white wash (the colour-temperature disc)
    const inner = r - ringW - r * 0.03;
    const lg = g.createLinearGradient(cx - inner, cy, cx + inner, cy);
    lg.addColorStop(0, '#fbe6c4'); lg.addColorStop(0.5, CREAM); lg.addColorStop(1, '#e6eef9');
    g.beginPath(); g.arc(cx, cy, inner, 0, Math.PI * 2); g.fillStyle = lg; g.fill();
    // three pucks (a triad) on the ring: own colour, cream rim, ink outline
    const pr = r * 0.17, pathR = r - ringW / 2;
    for (const deg of [20, 140, 260]) {
      const a = ((deg - 90) * Math.PI) / 180, x = cx + pathR * Math.cos(a), y = cy + pathR * Math.sin(a);
      g.save(); g.shadowColor = 'rgba(25,32,46,.35)'; g.shadowBlur = pr * 0.6; g.shadowOffsetY = pr * 0.2;
      g.beginPath(); g.arc(x, y, pr + pr * 0.14, 0, Math.PI * 2); g.fillStyle = INK; g.fill(); g.restore();
      g.beginPath(); g.arc(x, y, pr, 0, Math.PI * 2); g.fillStyle = GROUND; g.fill();
      g.beginPath(); g.arc(x, y, pr * 0.66, 0, Math.PI * 2); g.fillStyle = hsl(deg); g.fill();
    }
  }
  if (text) {
    g.fillStyle = INK; g.textBaseline = 'middle';
    g.font = `500 ${text.size}px Jost`; g.fillText(text.s, text.x, text.y);
  }
  return c.toDataURL('image/png');
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.setContent(html);
  await page.evaluate(async () => { await document.fonts.load('500 40px Jost'); });
  const out = [
    ['huey/icon.png', { w: 128, h: 128, scale: 1, marks: [{ cx: 64, cy: 64, r: 58 }] }],
    ['huey/logo.png', { w: 250, h: 100, scale: 1, marks: [{ cx: 50, cy: 50, r: 42 }], text: { s: 'Huey', x: 106, y: 52, size: 54 } }],
  ];
  for (const [file, opts] of out) {
    const url = await page.evaluate(draw, opts);
    writeFileSync(path.join(root, file), Buffer.from(url.split(',')[1], 'base64'));
    console.log('wrote', file);
  }
} finally { await browser.close(); }
