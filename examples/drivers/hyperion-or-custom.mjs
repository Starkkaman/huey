// Huey JS driver: send colours to a device with its own REST/JSON API (here a Hyperion-style JSON-RPC
// endpoint on the fictional host example.local). JS drivers run inside Huey with the add-on's permissions:
// only use code you wrote or have read. Reference: docs/DRIVERS.md.
const HOST = 'http://example.local:8090'; // your device
const PRIORITY = 50;

/** hue 0..360, saturation 0..1 → [r, g, b] 0..255 */
function hsToRgb(h, s) {
  const f = (n) => {
    const k = (n + h / 60) % 6;
    return Math.round(255 * (1 - s * Math.max(0, Math.min(k, 4 - k, 1))));
  };
  return [f(5), f(3), f(1)];
}

async function rpc(ctx, body) {
  const res = await ctx.fetch(`${HOST}/json-rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`device answered HTTP ${res.status}`);
  const reply = await res.json();
  if (reply.success === false) throw new Error(reply.error ?? 'device refused the command');
}

export default {
  id: 'ambient-rest',
  name: 'Ambient light (REST)',
  minIntervalMs: 100,

  // Synchronous: return true for the lights this driver should own.
  match(light) {
    return light.id === 'light.tv_ambient';
  },

  // Synchronous: what the wheel may offer for this light.
  caps() {
    return { colour: true, white: false, brightness: true };
  },

  // Async, at most 5 s. Throw to report an error (it shows as a toast).
  async apply(cmd, ctx) {
    if (cmd.on === false) {
      await rpc(ctx, { command: 'clear', priority: PRIORITY });
      return;
    }
    if (cmd.brightness !== undefined) {
      await rpc(ctx, { command: 'adjustment', adjustment: { brightness: Math.round(cmd.brightness * 100) } });
    }
    if (cmd.hs) {
      await rpc(ctx, { command: 'color', color: hsToRgb(cmd.hs[0], cmd.hs[1]), priority: PRIORITY, origin: 'Huey' });
    }
    ctx.log.debug('applied', cmd);
  },
};
