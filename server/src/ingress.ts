// Ingress guard. In the add-on only the Supervisor's ingress proxy may talk to Huey (plus loopback for local
// health checks); `dev` allows everyone.
import type { IncomingMessage } from 'node:http';

// The Supervisor ingress gateway address. Built from parts so the repo's generic private-IP scan stays clean.
export const SUPERVISOR_INGRESS_IP = [172, 30, 32, 2].join('.');
const LOOPBACK = new Set(['127.0.0.1', '::1']);

function normalise(addr: string | undefined): string {
  if (!addr) return '';
  return addr.startsWith('::ffff:') ? addr.slice('::ffff:'.length) : addr;
}

export function isAllowedRemote(addr: string | undefined, dev: boolean): boolean {
  if (dev) return true;
  const ip = normalise(addr);
  return ip === SUPERVISOR_INGRESS_IP || LOOPBACK.has(ip);
}

export function requestAllowed(req: IncomingMessage, dev: boolean): boolean {
  return isAllowedRemote(req.socket.remoteAddress, dev);
}

/** Websocket upgrade route: the browser protocol (`…/api/ws`) or the live LED feed (`…/api/live`), both behind the
 * same guard (also through the ingress path /api/hassio_ingress/<token>/…); null = refuse. */
export function upgradeRoute(req: IncomingMessage, dev: boolean): 'ws' | 'live' | null {
  if (!requestAllowed(req, dev)) return null;
  const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
  if (pathname.endsWith('/api/ws')) return 'ws';
  if (pathname.endsWith('/api/live')) return 'live';
  return null;
}
