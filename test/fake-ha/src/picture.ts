// Test pictures for media_player artwork: vertical colour bands of known shares, as PNG (pngjs) or JPEG (jpeg-js).
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';

export interface Band {
  rgb: [number, number, number];
  /** Share of the width, 0..1 (shares should add up to 1). */
  share: number;
}

export type PictureFormat = 'png' | 'jpeg';

/** Default artwork: 50 % red, 30 % blue, 20 % green. */
export const DEMO_BANDS: Band[] = [
  { rgb: [220, 40, 40], share: 0.5 },
  { rgb: [40, 60, 200], share: 0.3 },
  { rgb: [40, 180, 90], share: 0.2 },
];

export function makePicture(bands: Band[], format: PictureFormat = 'png', width = 80, height = 60): Buffer {
  const data = Buffer.alloc(width * height * 4);
  const edges: number[] = [];
  let acc = 0;
  for (const b of bands) edges.push((acc += b.share));
  for (let x = 0; x < width; x++) {
    const f = (x + 0.5) / width;
    const band = bands[Math.max(0, edges.findIndex((e) => f <= e + 1e-9))] ?? bands[bands.length - 1]!;
    for (let y = 0; y < height; y++) {
      const i = (y * width + x) * 4;
      data[i] = band.rgb[0];
      data[i + 1] = band.rgb[1];
      data[i + 2] = band.rgb[2];
      data[i + 3] = 255;
    }
  }
  if (format === 'jpeg') return Buffer.from(jpeg.encode({ data, width, height }, 90).data);
  const png = new PNG({ width, height });
  data.copy(png.data);
  return PNG.sync.write(png);
}
