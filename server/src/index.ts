// Huey add-on entry point.
// In the add-on: HA via the Supervisor proxy with SUPERVISOR_TOKEN.
// For development: HUEY_HA_URL / HUEY_HA_TOKEN override (e.g. the fake HA).
import { fileURLToPath } from 'node:url';
import { startApp } from './app.js';
import { DEFAULT_DRIVERS_DIR } from './drivers/user/index.js';
import { log } from './log.js';
import { dataDir } from './store.js';

const haUrl = process.env.HUEY_HA_URL ?? 'ws://supervisor/core/websocket';
const haToken = process.env.HUEY_HA_TOKEN ?? process.env.SUPERVISOR_TOKEN ?? '';
if (!haToken) log.warn('no HA token (SUPERVISOR_TOKEN or HUEY_HA_TOKEN); HA will reject the connection');

const app = await startApp({
  port: Number(process.env.HUEY_PORT ?? 8099),
  haUrl,
  haToken,
  // server/dist/index.js (or server/src/index.ts in dev) → web/dist
  webDir: process.env.HUEY_WEB_DIR ?? fileURLToPath(new URL('../../web/dist', import.meta.url)),
  dataDir: dataDir(),
  // The add-on's public config folder (addon_config map) is /config inside the container.
  driversDir: process.env.HUEY_DRIVERS || DEFAULT_DRIVERS_DIR,
  // Only the Supervisor ingress proxy may connect, unless dev mode is asked for explicitly (HUEY_DEV=1, set by
  // tools/dev.mjs and the UI test stack). A missing token must never open the server to everyone.
  dev: process.env.HUEY_DEV === '1',
});

const stop = () => {
  log.info('shutting down');
  void app.close().then(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
