import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { Store } from '../src/store.js';

it('store round-trips JSON in the data dir', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'huey-store-'));
  try {
    const store = new Store(dir);
    expect((await store.load()).wizardDone).toBe(false);
    await store.update({ wizardDone: true });
    expect(JSON.parse(await readFile(path.join(dir, 'huey.json'), 'utf8')).wizardDone).toBe(true);
    expect((await new Store(dir).load()).wizardDone).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
