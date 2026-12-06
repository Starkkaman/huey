// Starts the dev stack for UI tests on its own ports: fake HA (+ fake WLED) → Huey server → Vite.
// Usage: const stack = await startStack(); ... await stack.stop();  (or `node test/ui/stack.mjs` to keep it running)
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const bin = (name) => path.join(root, 'node_modules', '.bin', name);

/** Wait budget for UI conditions (ms); CI runners are slower than a dev box. */
export const TIMEOUT = Number(process.env.HUEY_UI_TIMEOUT ?? 15000);
/** HUEY_UI_SLOW=1: throttle the page's CPU 4x (Chromium CDP) to reproduce slow CI runners locally. */
export async function slowDown(page) {
  if (process.env.HUEY_UI_SLOW !== '1') return;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
}

export async function startStack({ base = 18000, log = false } = {}) {
  const data = mkdtempSync(path.join(tmpdir(), 'huey-ui-'));
  const ports = { ha: base + 124, wled: base + 125, server: base + 99, vite: base + 173 };
  const env = {
    ...process.env,
    FAKE_HA_PORT: String(ports.ha), FAKE_WLED_PORT: String(ports.wled), FAKE_HA_TOKEN: 'ui-token',
    HUEY_DEV: '1', HUEY_HA_URL: `ws://127.0.0.1:${ports.ha}/api/websocket`, HUEY_HA_TOKEN: 'ui-token',
    HUEY_PORT: String(ports.server), HUEY_VITE_PORT: String(ports.vite), HUEY_DATA: data, HUEY_LOG_LEVEL: 'warn',
  };
  const procs = [
    spawn(bin('tsx'), ['test/fake-ha/src/main.ts'], { cwd: root, env }),
    spawn(bin('tsx'), ['server/src/index.ts'], { cwd: root, env }),
    spawn(bin('vite'), ['--strictPort', '--host', '127.0.0.1', '--port', String(ports.vite)], { cwd: path.join(root, 'web'), env }),
  ];
  for (const p of procs) {
    p.stdout.setEncoding('utf8'); p.stderr.setEncoding('utf8');
    if (log) { p.stdout.on('data', (d) => process.stdout.write(d)); p.stderr.on('data', (d) => process.stderr.write(d)); }
    else { p.stdout.resume(); p.stderr.resume(); } // drain: a full pipe would block the child's writes
  }
  const url = `http://127.0.0.1:${ports.vite}/`;
  const t0 = Date.now();
  for (;;) {
    // Vite is often up before the server (tsx compiles first): wait for both, and for the server's HA link.
    try {
      // bounded: a socket that accepts but never answers must not hang the start
      const health = await (await fetch(`http://127.0.0.1:${ports.server}/api/health`, { signal: AbortSignal.timeout(2000) })).json();
      if (health.ha && (await fetch(url, { signal: AbortSignal.timeout(5000) })).ok) break;
    } catch { /* not up yet */ }
    if (Date.now() - t0 > 30000) { for (const p of procs) p.kill('SIGTERM'); throw new Error('dev stack did not start'); }
    await new Promise((r) => setTimeout(r, 250));
  }
  return {
    url, ports, data, token: env.HUEY_HA_TOKEN,
    async stop() {
      // wait for each child to exit (SIGKILL after 5 s): a child left running keeps this test file's process alive
      await Promise.all(procs.map((p) => {
        if (p.exitCode !== null || p.signalCode !== null) return undefined;
        return new Promise((r) => {
          const k = setTimeout(() => p.kill('SIGKILL'), 5000);
          p.once('exit', () => { clearTimeout(k); r(); });
          p.kill('SIGTERM');
        });
      }));
      rmSync(data, { recursive: true, force: true });
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const s = await startStack({ log: true });
  console.log('UI stack on', s.url);
  process.on('SIGINT', () => void s.stop().then(() => process.exit(0)));
}
