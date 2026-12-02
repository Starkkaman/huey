// Artwork → palette: decode PNG/JPEG in pure JS (pngjs, jpeg-js), downscale by sampling, k-means (k-means++
// seeding with a fixed seed, so the same picture always gives the same palette). Colours come out sorted by
// how much of the picture they cover.
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { rng, type Rgb } from './colour.js';

export interface Image {
  width: number;
  height: number;
  /** RGBA, 4 bytes per pixel. */
  data: Uint8Array;
}

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const SAMPLE_SIDE = 48;

export function decodeImage(buf: Uint8Array): Image {
  if (buf.length > MAX_IMAGE_BYTES) throw new Error('image too large');
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (b.length > 8 && b.readUInt32BE(0) === 0x89504e47) {
    const png = PNG.sync.read(b);
    return { width: png.width, height: png.height, data: png.data };
  }
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8) {
    const img = jpeg.decode(b, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: 40, maxMemoryUsageInMB: 256 });
    return { width: img.width, height: img.height, data: img.data };
  }
  throw new Error('unsupported image (PNG or JPEG only)');
}

/** Up to SAMPLE_SIDE² pixels (opaque ones), each the average of its cell. */
export function samplePixels(img: Image, side = SAMPLE_SIDE): Rgb[] {
  const out: Rgb[] = [];
  const cols = Math.min(side, img.width);
  const rows = Math.min(side, img.height);
  for (let cy = 0; cy < rows; cy++) {
    const y0 = Math.floor((cy * img.height) / rows);
    const y1 = Math.max(y0 + 1, Math.floor(((cy + 1) * img.height) / rows));
    for (let cx = 0; cx < cols; cx++) {
      const x0 = Math.floor((cx * img.width) / cols);
      const x1 = Math.max(x0 + 1, Math.floor(((cx + 1) * img.width) / cols));
      // Average a few pixels of the cell (at most 4×4) instead of all of them.
      const sy = Math.max(1, Math.floor((y1 - y0) / 4));
      const sx = Math.max(1, Math.floor((x1 - x0) / 4));
      let r = 0, g = 0, bl = 0, n = 0;
      for (let y = y0; y < y1; y += sy)
        for (let x = x0; x < x1; x += sx) {
          const i = (y * img.width + x) * 4;
          if (img.data[i + 3]! < 128) continue;
          r += img.data[i]!;
          g += img.data[i + 1]!;
          bl += img.data[i + 2]!;
          n++;
        }
      if (n) out.push([r / n, g / n, bl / n]);
    }
  }
  return out;
}

const dist2 = (a: Rgb, b: Rgb) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;

/** k-means on rgb; returns up to k centres (rounded) with their share of the pixels, largest first. */
export function kmeans(pixels: Rgb[], k = 5, iterations = 12): { colour: Rgb; share: number }[] {
  if (!pixels.length) return [];
  const rand = rng(0x5eed);
  const centres: Rgb[] = [pixels[Math.floor(rand() * pixels.length)]!];
  // k-means++ seeding.
  while (centres.length < k) {
    const d = pixels.map((p) => Math.min(...centres.map((c) => dist2(p, c))));
    const total = d.reduce((a, b) => a + b, 0);
    if (total === 0) break; // fewer distinct colours than k
    let pick = rand() * total;
    let i = 0;
    while (i < d.length - 1 && (pick -= d[i]!) > 0) i++;
    centres.push([...pixels[i]!]);
  }
  const assign = new Array<number>(pixels.length).fill(0);
  for (let it = 0; it < iterations; it++) {
    let moved = false;
    pixels.forEach((p, i) => {
      let best = 0;
      let bd = Infinity;
      centres.forEach((c, j) => {
        const dd = dist2(p, c);
        if (dd < bd) {
          bd = dd;
          best = j;
        }
      });
      if (assign[i] !== best) moved = true;
      assign[i] = best;
    });
    const sums = centres.map(() => [0, 0, 0, 0]);
    pixels.forEach((p, i) => {
      const s = sums[assign[i]!]!;
      s[0]! += p[0];
      s[1]! += p[1];
      s[2]! += p[2];
      s[3]! += 1;
    });
    sums.forEach((s, j) => {
      if (s[3]) centres[j] = [s[0]! / s[3], s[1]! / s[3], s[2]! / s[3]];
    });
    if (!moved && it > 0) break;
  }
  const counts = centres.map(() => 0);
  for (const a of assign) counts[a]!++;
  return centres
    .map((c, j) => ({ colour: c.map((x) => Math.round(x)) as Rgb, share: counts[j]! / pixels.length }))
    .filter((c) => c.share > 0)
    .sort((a, b) => b.share - a.share);
}

/** Picture bytes → up to `k` colours, most covering first. */
export function extractPalette(buf: Uint8Array, k = 5): Rgb[] {
  return kmeans(samplePixels(decodeImage(buf)), k).map((c) => c.colour);
}
