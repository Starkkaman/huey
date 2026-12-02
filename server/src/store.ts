// Persistent JSON store: $HUEY_DATA/huey.json (default /data/huey.json in the add-on).
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export interface StoreData {
  version: 1;
  wizardDone: boolean;
  settings: Record<string, unknown>;
  [key: string]: unknown;
}

const DEFAULTS: StoreData = { version: 1, wizardDone: false, settings: {} };

export function dataDir(): string {
  return process.env.HUEY_DATA ?? '/data';
}

export class Store {
  data: StoreData = structuredClone(DEFAULTS);
  readonly file: string;
  private writing: Promise<void> = Promise.resolve();

  constructor(dir: string = dataDir()) {
    this.file = path.join(dir, 'huey.json');
  }

  async load(): Promise<StoreData> {
    try {
      const raw = await readFile(this.file, 'utf8');
      this.data = { ...structuredClone(DEFAULTS), ...(JSON.parse(raw) as Partial<StoreData>) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      this.data = structuredClone(DEFAULTS);
    }
    return this.data;
  }

  /** Merge a patch and write atomically (temp file + rename). Writes are serialised. */
  update(patch: Partial<StoreData>): Promise<void> {
    this.data = { ...this.data, ...patch };
    const snapshot = JSON.stringify(this.data, null, 2);
    this.writing = this.writing.then(async () => {
      await mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, snapshot);
      await rename(tmp, this.file);
    });
    return this.writing;
  }
}
