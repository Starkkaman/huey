#!/usr/bin/env node
// Draws the placeholder add-on icon (256x256) and logo (250x100): a colour wheel, hue by angle and
// saturation by radius, with an antialiased edge. No third-party art. Run: node tools/make-icons.mjs
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(w, h, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
function hsv(h, s, v) {
  const f = (n) => {
    const k = (n + h / 60) % 6;
    return v - v * s * Math.max(0, Math.min(k, 4 - k, 1));
  };
  return [f(5), f(3), f(1)];
}
function wheel(w, h, cx, cy, r) {
  const buf = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const dx = x + 0.5 - cx;
      const dy = y + 0.5 - cy;
      const d = Math.hypot(dx, dy);
      const alpha = Math.max(0, Math.min(1, r - d + 0.5));
      if (alpha <= 0) continue;
      const hue = ((Math.atan2(dy, dx) * 180) / Math.PI + 360 + 90) % 360;
      const [rr, gg, bb] = hsv(hue, Math.min(1, d / (r * 0.92)), 1);
      const i = (y * w + x) * 4;
      buf[i] = Math.round(rr * 255);
      buf[i + 1] = Math.round(gg * 255);
      buf[i + 2] = Math.round(bb * 255);
      buf[i + 3] = Math.round(alpha * 255);
    }
  return buf;
}

writeFileSync(path.join(root, 'huey/icon.png'), png(256, 256, wheel(256, 256, 128, 128, 120)));
writeFileSync(path.join(root, 'huey/logo.png'), png(250, 100, wheel(250, 100, 125, 50, 46)));
console.log('wrote huey/icon.png and huey/logo.png');
