// Persistent JSON store: $HUEY_DATA/huey.json (default /data/huey.json in the add-on).
// Writes are atomic (temp file + fsync + rename) and serialised.
import { mkdir, open, readFile, rename } from 'node:fs/promises';
import path from 'node:path';
import type { Hs, Settings } from './protocol.js';
import { defaultSettings, loadSettings, MAX_STOPS, parseHs } from './settings.js';

export interface StoreData {
  version: 1;
  settings: Settings;
  /** Last strip gradient per light id (from `stops`). */
  stops: Record<string, Hs[]>;
  /** Running effects (engine/index.ts PersistedRun), resumed after a restart; validated by the engine. */
  effects: unknown[];
}

function defaults(): StoreData {
  return { version: 1, settings: defaultSettings(), stops: {}, effects: [] };
}

export function dataDir(): string {
  return process.env.HUEY_DATA ?? '/data';
}

function loadStops(raw: unknown): Record<string, Hs[]> {
  const out: Record<string, Hs[]> = {};
  if (typeof raw !== 'object' || raw === null) return out;
  for (const [id, list] of Object.entries(raw)) {
    if (!Array.isArray(list)) continue;
    // Gradients saved before 0.1.6 could have 4–5 stops: their first MAX_STOPS (3) are kept.
    const stops = list.map(parseHs).filter((x): x is Hs => Boolean(x)).slice(0, MAX_STOPS);
    if (stops.length) out[id] = stops;
  }
  return out;
}

export class Store {
  data: StoreData = defaults();
  readonly file: string;
  private writing: Promise<void> = Promise.resolve();

  constructor(dir: string = dataDir()) {
    this.file = path.join(dir, 'huey.json');
  }

  async load(): Promise<StoreData> {
    let raw: Record<string, unknown> = {};
    try {
      raw = JSON.parse(await readFile(this.file, 'utf8')) as Record<string, unknown>;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
    }
    const settings = loadSettings(raw.settings);
    // Scaffold files kept wizardDone at the top level.
    if (raw.wizardDone === true) settings.wizardDone = true;
    this.data = { version: 1, settings, stops: loadStops(raw.stops), effects: Array.isArray(raw.effects) ? raw.effects : [] };
    return this.data;
  }

  /** Merge a patch and write atomically. Writes are serialised; the promise settles when this write is on disk. */
  update(patch: Partial<Omit<StoreData, 'version'>>): Promise<void> {
    this.data = { ...this.data, ...patch };
    const snapshot = JSON.stringify(this.data, null, 2);
    const write = this.writing.then(async () => {
      await mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      const fh = await open(tmp, 'w');
      try {
        await fh.writeFile(snapshot);
        await fh.sync();
      } finally {
        await fh.close();
      }
      await rename(tmp, this.file);
    });
    // Keep the chain alive after a failed write; the caller still sees the error.
    this.writing = write.catch(() => undefined);
    return write;
  }
}
