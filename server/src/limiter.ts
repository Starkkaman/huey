// Per-light rate limiter: at most one command in flight per light, commands coalesce to the latest wanted
// state, and sends to one light are at least intervalFor(light) ms apart. When a command carries no
// transition, one of about the interval is added so sparse updates glide (marked autoTransition).
import type { DriverCommand } from './drivers/types.js';

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
};

export interface LimiterOptions {
  send(cmd: DriverCommand): Promise<void>;
  /** Minimum ms between two sends to this light (read at send time, so settings apply at once). */
  intervalFor(lightId: string): number;
  /** A failed send; the queue carries on. */
  onError(cmd: DriverCommand, err: Error): void;
  clock?: Clock;
  /** Add transition ≈ interval when a command has none (default true). */
  autoTransition?: boolean;
}

interface Lane {
  pending?: DriverCommand;
  inFlight: boolean;
  lastSent: number;
  timer?: unknown;
}

function defined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** Fold a newer command into an older wanted state for the same light. */
export function mergeCommand(prev: DriverCommand | undefined, next: DriverCommand): DriverCommand {
  const n = defined(next) as DriverCommand;
  if (!prev || n.on === false || prev.on === false) return { ...n };
  const out: DriverCommand = { ...prev, ...n };
  if (n.hs) delete out.kelvin;
  else if (n.kelvin !== undefined) delete out.hs;
  // A newer plain colour on a queued gradient (e.g. a strip's restore after a native effect, then a direct `set`)
  // becomes its first stop: drivers let stops win over hs, so the colour would otherwise be lost.
  if (n.hs && !n.stops && prev.stops?.length) {
    out.stops = [n.hs, ...prev.stops.slice(1)];
    delete out.hs;
  }
  if (prev.perMember && n.perMember) {
    const pm = { ...prev.perMember };
    for (const [m, v] of Object.entries(n.perMember)) pm[m] = { ...(pm[m] ?? {}), ...defined(v) };
    out.perMember = pm;
  }
  return out;
}

export class RateLimiter {
  private lanes = new Map<string, Lane>();
  private clock: Clock;
  private closed = false;

  constructor(private opts: LimiterOptions) {
    this.clock = opts.clock ?? systemClock;
  }

  submit(cmd: DriverCommand): void {
    if (this.closed) return;
    let lane = this.lanes.get(cmd.lightId);
    if (!lane) {
      lane = { inFlight: false, lastSent: -Infinity };
      this.lanes.set(cmd.lightId, lane);
    }
    lane.pending = mergeCommand(lane.pending, cmd);
    this.pump(cmd.lightId, lane);
  }

  /** Drop a light's queued (not yet sent) command. */
  cancel(lightId: string): void {
    const lane = this.lanes.get(lightId);
    if (lane) delete lane.pending;
  }

  /** Queued command for a light (for tests and diagnostics). */
  pending(lightId: string): DriverCommand | undefined {
    return this.lanes.get(lightId)?.pending;
  }

  busy(lightId: string): boolean {
    const lane = this.lanes.get(lightId);
    return Boolean(lane && (lane.inFlight || lane.pending));
  }

  close(): void {
    this.closed = true;
    for (const lane of this.lanes.values()) if (lane.timer !== undefined) this.clock.clearTimeout(lane.timer);
    this.lanes.clear();
  }

  private pump(id: string, lane: Lane): void {
    if (this.closed || lane.inFlight || !lane.pending || lane.timer !== undefined) return;
    const interval = Math.max(0, this.opts.intervalFor(id));
    const now = this.clock.now();
    const wait = lane.lastSent + interval - now;
    if (wait > 0) {
      lane.timer = this.clock.setTimeout(() => {
        lane.timer = undefined;
        this.pump(id, lane);
      }, wait);
      return;
    }
    const cmd = lane.pending;
    delete lane.pending;
    if (cmd.transition === undefined && this.opts.autoTransition !== false && interval > 0) {
      cmd.transition = interval / 1000;
      cmd.autoTransition = true;
    }
    lane.inFlight = true;
    lane.lastSent = now;
    let sending: Promise<void>;
    try {
      sending = Promise.resolve(this.opts.send(cmd));
    } catch (err) {
      sending = Promise.reject(err as Error);
    }
    void sending
      .catch((err: unknown) => {
        try {
          this.opts.onError(cmd, err instanceof Error ? err : new Error(String(err)));
        } catch {
          /* error reporting must not stop the queue */
        }
      })
      .finally(() => {
        // Lanes are kept (one per light) so lastSent survives idle periods.
        lane.inFlight = false;
        this.pump(id, lane);
      });
  }
}
