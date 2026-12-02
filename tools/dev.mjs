#!/usr/bin/env node
// `npm run dev`: fake HA (+ fake WLED) → Huey server (tsx watch) → Vite dev server, all in one terminal.
// Ports: fake HA 8124, fake WLED 8125, server 8099, Vite 5173 (override with FAKE_HA_PORT, FAKE_WLED_PORT,
// HUEY_PORT, HUEY_VITE_PORT). Ctrl-C stops everything.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bin = (name) => path.join(root, 'node_modules', '.bin', name);

const fakePort = process.env.FAKE_HA_PORT ?? '8124';
const token = 'dev-token';
const env = {
  ...process.env,
  FAKE_HA_PORT: fakePort,
  FAKE_WLED_PORT: process.env.FAKE_WLED_PORT ?? '8125',
  FAKE_HA_TOKEN: token,
  HUEY_DEV: '1', HUEY_HA_URL: `ws://127.0.0.1:${fakePort}/api/websocket`,
  HUEY_HA_TOKEN: token,
  HUEY_PORT: process.env.HUEY_PORT ?? '8099',
  HUEY_DATA: process.env.HUEY_DATA ?? path.join(root, '.dev-data'),
  HUEY_LOG_LEVEL: process.env.HUEY_LOG_LEVEL ?? 'debug',
};

const procs = [
  { name: 'fake-ha', color: 35, cmd: bin('tsx'), args: ['test/fake-ha/src/main.ts'] },
  { name: 'server', color: 36, cmd: bin('tsx'), args: ['watch', '--clear-screen=false', 'server/src/index.ts'] },
  { name: 'web', color: 33, cmd: bin('vite'), args: ['--strictPort'], cwd: path.join(root, 'web') },
];

const children = [];
let stopping = false;

function prefix(p, stream, out) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buf += chunk;
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) out.write(`\x1b[${p.color}m[${p.name}]\x1b[0m ${line}\n`);
  });
}

function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const c of children) if (c.exitCode === null) c.kill('SIGTERM');
  setTimeout(() => process.exit(code), 1500).unref();
}

for (const p of procs) {
  const child = spawn(p.cmd, p.args, { cwd: p.cwd ?? root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  prefix(p, child.stdout, process.stdout);
  prefix(p, child.stderr, process.stderr);
  child.on('exit', (code) => {
    if (!stopping) {
      console.error(`[${p.name}] exited with ${code}; stopping the rest`);
      stop(code ?? 1);
    } else if (children.every((c) => c.exitCode !== null || c.signalCode !== null)) {
      process.exit(0);
    }
  });
  children.push(child);
}

process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
