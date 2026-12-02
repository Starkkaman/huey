// User drivers: loads *.yaml / *.yml / *.mjs from the drivers folder ($HUEY_DRIVERS, default /config/drivers,
// the add-on's public config folder) and registers them ahead of the built-ins, in filename order.
// A broken driver never breaks the others: load, match, caps and apply errors are caught per driver and show
// up as a toast and in the status list (docs/DRIVERS.md, docs/PROTOCOL.md `drivers`).
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { log } from '../../log.js';
import type { DriverStatus } from '../../protocol.js';
import { haCaps } from '../ha-light.js';
import { PRIORITY } from '../index.js';
import type { DriverRegistry } from '../registry.js';
import type { Driver } from '../types.js';
import { importJsDriver, jsDriver, JS_TIMEOUT_MS } from './js-driver.js';
import type { UserDriverHost } from './types.js';
import { parseYamlDriver, yamlDriver } from './yaml-driver.js';

export { DriverConfigError, type JsDriverContext, type UserCommand, type UserDriverHost } from './types.js';

export const DEFAULT_DRIVERS_DIR = '/config/drivers';
const DRIVER_FILE = /\.(ya?ml|mjs)$/i;

export interface UserDriversOptions {
  dir: string;
  registry: DriverRegistry;
  host: UserDriverHost;
  /** Lights a driver owns now (for the status list). */
  lightsFor(driverId: string): string[];
  /** A driver failed (load or runtime). */
  onToast?(text: string): void;
  /** The status list changed outside load() (a runtime error). */
  onChange?(): void;
  /** JS apply() timeout (ms). */
  timeoutMs?: number;
}

interface Entry {
  id: string;
  file: string;
  ok: boolean;
  error?: string;
  /** phase + message of the last runtime error (the same error on other lights is not repeated). */
  errorKey?: string;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export class UserDrivers {
  private entries: Entry[] = [];
  private registered: string[] = [];
  private version = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private opts: UserDriversOptions) {}

  get dir(): string {
    return this.opts.dir;
  }

  status(): DriverStatus[] {
    return this.entries.map((e) => ({
      id: e.id,
      file: e.file,
      ok: e.ok,
      ...(e.error !== undefined ? { error: e.error } : {}),
      lights: e.ok ? this.opts.lightsFor(e.id) : [],
    }));
  }

  /** (Re)load every driver file. Previously loaded user drivers are replaced. Never throws; calls run one at a time. */
  load(): Promise<DriverStatus[]> {
    const next = this.queue.then(() => this.loadNow());
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async loadNow(): Promise<DriverStatus[]> {
    const version = ++this.version;
    const { registry } = this.opts;
    for (const id of this.registered) registry.unregister(id);
    this.registered = [];
    this.entries = [];

    let names: string[];
    try {
      names = (await readdir(this.opts.dir, { withFileTypes: true })).filter((d) => d.isFile() && DRIVER_FILE.test(d.name)).map((d) => d.name);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') log.info(`no user drivers folder at ${this.opts.dir}`);
      else log.warn(`cannot read user drivers folder ${this.opts.dir}: ${message(err)}`);
      return this.status();
    }
    names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    const used = new Map<string, string>();
    for (const file of names) {
      const full = path.join(this.opts.dir, file);
      const entry: Entry = { id: file.replace(DRIVER_FILE, ''), file, ok: false };
      this.entries.push(entry);
      try {
        const driver = /\.mjs$/i.test(file)
          ? jsDriver(await importJsDriver(full, version), this.opts.host, this.opts.timeoutMs ?? JS_TIMEOUT_MS)
          : yamlDriver(parseYamlDriver(await readFile(full, 'utf8')));
        entry.id = driver.id;
        const clash = used.get(driver.id);
        if (clash) throw new Error(`id "${driver.id}" is already used by ${clash}`);
        if (registry.get(driver.id)) throw new Error(`id "${driver.id}" is taken by a built-in driver`);
        used.set(driver.id, file);
        registry.register(this.guard(driver, entry), PRIORITY.user);
        this.registered.push(driver.id);
        entry.ok = true;
        log.info(`user driver ${driver.id} loaded from ${file}`);
      } catch (err) {
        entry.error = message(err);
        log.warn(`user driver ${file}: ${entry.error}`);
        this.opts.onToast?.(`Driver ${file}: ${entry.error}`);
      }
    }
    return this.status();
  }

  private fail(entry: Entry, phase: 'match' | 'caps' | 'apply', lightId: string, err: unknown, toast: boolean) {
    const key = `${phase}: ${message(err)}`;
    if (entry.errorKey === key) return;
    entry.errorKey = key;
    const text = `${phase}(${lightId}): ${message(err)}`;
    entry.error = text;
    log.warn(`user driver ${entry.id} (${entry.file}): ${text}`);
    if (toast) this.opts.onToast?.(`Driver ${entry.file}: ${text}`);
    this.opts.onChange?.();
  }

  /** Wrap a driver so its errors stay its own: match → no match, caps → HA caps, apply → recorded + rethrown. */
  private guard(d: Driver, entry: Entry): Driver {
    return {
      id: d.id,
      minIntervalMs: d.minIntervalMs,
      match: (light, ctx) => {
        try {
          return d.match(light, ctx);
        } catch (err) {
          this.fail(entry, 'match', light.id, err, true);
          return false;
        }
      },
      caps: (light, ctx) => {
        try {
          return d.caps(light, ctx);
        } catch (err) {
          this.fail(entry, 'caps', light.id, err, true);
          return haCaps(light);
        }
      },
      apply: async (cmd, ctx) => {
        try {
          await d.apply(cmd, ctx);
        } catch (err) {
          // The rate limiter turns the rethrown error into a toast.
          this.fail(entry, 'apply', cmd.lightId, err, false);
          throw err;
        }
      },
    };
  }
}
