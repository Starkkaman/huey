// Standalone fake HA for `npm run dev`. Env: FAKE_HA_PORT (8124), FAKE_WLED_PORT (8125), FAKE_HA_TOKEN (dev-token).
import { startFakeHa } from './server.js';

const fake = await startFakeHa({
  port: Number(process.env.FAKE_HA_PORT ?? 8124),
  wledPort: Number(process.env.FAKE_WLED_PORT ?? 8125),
  token: process.env.FAKE_HA_TOKEN ?? 'dev-token',
});
console.log(`fake HA on ${fake.url}, fake WLED on http://${fake.wled.host}`);

const stop = () => {
  void fake.close().then(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
