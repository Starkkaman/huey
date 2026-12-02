// HA's HTTP API next to its websocket: artwork (entity_picture, e.g. /api/media_player_proxy/...) is fetched
// there with the same token. Add-on: ws://supervisor/core/websocket → http://supervisor/core (SUPERVISOR_TOKEN);
// dev: ws://host:8123/api/websocket → http://host:8123.
import { MAX_IMAGE_BYTES } from './palette.js';

export function haHttpBase(wsUrl: string): string {
  const u = new URL(wsUrl);
  u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:';
  u.pathname = u.pathname.replace(/\/(api\/)?websocket\/?$/, '');
  u.search = '';
  u.hash = '';
  return u.toString().replace(/\/$/, '');
}

/** Picture fetcher: paths go to HA with the token; absolute URLs on other hosts are fetched without it. */
export function haImageFetcher(base: string, token: string, timeoutMs = 8000): (url: string) => Promise<Uint8Array> {
  const origin = new URL(base).origin;
  return async (url) => {
    const abs = /^https?:\/\//i.test(url) ? url : base + (url.startsWith('/') ? url : `/${url}`);
    const sameHost = new URL(abs).origin === origin;
    const res = await fetch(abs, {
      headers: sameHost && token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(timeoutMs),
    });
    // Never put the URL in errors: entity_picture carries an access token in its query.
    if (!res.ok) throw new Error(`picture request failed (HTTP ${res.status})`);
    const len = Number(res.headers.get('content-length') ?? 0);
    if (len > MAX_IMAGE_BYTES) throw new Error('picture too large');
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length > MAX_IMAGE_BYTES) throw new Error('picture too large');
    return buf;
  };
}
