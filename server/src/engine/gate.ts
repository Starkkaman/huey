// Global cap for engine commands: at most `perSecond` commands in any 1 s window across all capped lights
// (everything but WLED), with fair queueing: one coalesced command per light, served round-robin in the order
// the lights asked. The per-light rate limiter still applies after the gate.
import type { DriverCommand } from '../drivers/types.js';
import type { Clock } from '../limiter.js';
import { mergeCommand } from '../limiter.js';

export const GLOBAL_PER_SECOND = 8;
const WINDOW_MS = 1000;

export class Gate {
  private queue = new Map<string, DriverCommand>();
  private sent: number[] = [];
  private timer: unknown;
  private closed = false;

  constructor(
    private clock: Clock,
    private send: (cmd: DriverCommand) => void,
    private perSecond = GLOBAL_PER_SECOND,
  ) {}

  submit(cmd: DriverCommand): void {
    if (this.closed) return;
    const prev = this.queue.get(cmd.lightId);
    // Coalesce in place: the light keeps its turn.
    this.queue.set(cmd.lightId, mergeCommand(prev, cmd));
    this.pump();
  }

  cancel(lightId: string): void {
    this.queue.delete(lightId);
  }

  waiting(): number {
    return this.queue.size;
  }

  close(): void {
    this.closed = true;
    this.queue.clear();
    if (this.timer !== undefined) this.clock.clearTimeout(this.timer);
    this.timer = undefined;
  }

  private pump(): void {
    if (this.closed || this.timer !== undefined) return;
    const now = this.clock.now();
    this.sent = this.sent.filter((t) => t > now - WINDOW_MS);
    while (this.queue.size && this.sent.length < this.perSecond) {
      const [id, cmd] = this.queue.entries().next().value as [string, DriverCommand];
      this.queue.delete(id);
      this.sent.push(now);
      this.send(cmd);
    }
    if (this.queue.size) {
      const wait = Math.max(1, this.sent[0]! + WINDOW_MS - now);
      this.timer = this.clock.setTimeout(() => {
        this.timer = undefined;
        this.pump();
      }, wait);
    }
  }
}
