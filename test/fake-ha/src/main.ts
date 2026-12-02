// Standalone fake HA for `npm run dev`. Env: FAKE_HA_PORT (8124), FAKE_WLED_PORT (8125), FAKE_HA_TOKEN (dev-token),
// FAKE_HA_SOURCES=1 (colour sources).
import { startFakeHa } from './server.js';

const fake = await startFakeHa({
  port: Number(process.env.FAKE_HA_PORT ?? 8124),
  wledPort: Number(process.env.FAKE_WLED_PORT ?? 8125),
  token: process.env.FAKE_HA_TOKEN ?? 'dev-token',
  // FAKE_HA_SOURCES=1 adds colour sources for sync (a palette sensor and a media player with artwork).
  sources: process.env.FAKE_HA_SOURCES === '1',
  // The strip starts on 3 colours in Color Gradient, so its read-back shows 3 stops (a solid strip reads back as 1).
  wledGradient: true,
});
console.log(`fake HA on ${fake.url}, fake WLED on http://${fake.wled.host}`);

const stop = () => {
  void fake.close().then(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
