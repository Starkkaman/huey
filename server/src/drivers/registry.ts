// Driver registry: ordered by priority (highest first); the first driver whose match() is true owns the light.
// Built-ins: group (10) and ha-light (0, catch-all). WLED (task 3) and user drivers (task 4) register with a
// higher priority via `register`.
import { log } from '../log.js';
import type { Light } from '../model.js';
import type { Driver, DriverContext } from './types.js';

interface Entry {
  driver: Driver;
  priority: number;
  seq: number;
}

export class DriverRegistry {
  private entries: Entry[] = [];
  private seq = 0;

  /** Add a driver; replaces one with the same id. Higher priority matches first; ties keep insertion order. */
  register(driver: Driver, priority = 50): void {
    this.entries = this.entries.filter((e) => e.driver.id !== driver.id);
    this.entries.push({ driver, priority, seq: this.seq++ });
    this.entries.sort((a, b) => b.priority - a.priority || a.seq - b.seq);
  }

  unregister(id: string): void {
    this.entries = this.entries.filter((e) => e.driver.id !== id);
  }

  get(id: string): Driver | undefined {
    return this.entries.find((e) => e.driver.id === id)?.driver;
  }

  list(): Driver[] {
    return this.entries.map((e) => e.driver);
  }

  /** First matching driver; a driver whose match() throws is skipped (and logged). */
  resolve(light: Light, ctx: DriverContext): Driver | undefined {
    for (const { driver } of this.entries) {
      try {
        if (driver.match(light, ctx)) return driver;
      } catch (err) {
        log.warn(`driver ${driver.id}: match failed for ${light.id}: ${(err as Error).message}`);
      }
    }
    return undefined;
  }
}
