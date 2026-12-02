// Effect runs: the registry is the source of truth for what runs where (a light belongs to at most one run).
// The engine (engine/index.ts) animates the runs and follows the 'change' events.
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { EffectParams, EffectState } from './protocol.js';

/** Emits 'change' (EffectState[]) whenever a run starts, stops or changes. */
export class EffectRegistry extends EventEmitter {
  private runs = new Map<string, EffectState>();

  list(): EffectState[] {
    return [...this.runs.values()].map((r) => structuredClone(r));
  }

  get(runId: string): EffectState | undefined {
    return this.runs.get(runId);
  }

  start(effect: string, lightIds: string[], params: EffectParams = {}): EffectState {
    const ids = [...new Set(lightIds)];
    this.removeLights(ids, false);
    const run: EffectState = { runId: randomUUID(), effect, lightIds: ids, params: { ...params }, ...(effect === 'native' ? { native: true } : {}) };
    this.runs.set(run.runId, run);
    this.changed();
    return structuredClone(run);
  }

  /** Put back a run saved before a restart (same runId); its lights leave other runs. */
  restore(run: EffectState): void {
    const ids = [...new Set(run.lightIds)];
    this.removeLights(ids, false);
    this.runs.set(run.runId, { ...structuredClone(run), lightIds: ids });
    this.changed();
  }

  stop(runId: string): boolean {
    const ok = this.runs.delete(runId);
    if (ok) this.changed();
    return ok;
  }

  setParams(runId: string, params: EffectParams): boolean {
    const run = this.runs.get(runId);
    if (!run) return false;
    run.params = { ...run.params, ...params };
    this.changed();
    return true;
  }

  /** Take lights out of whatever runs they are in; runs left without lights stop. Returns true if anything changed. */
  removeLights(lightIds: Iterable<string>, emit = true): boolean {
    const drop = new Set(lightIds);
    let changed = false;
    for (const [id, run] of this.runs) {
      const left = run.lightIds.filter((l) => !drop.has(l));
      if (left.length === run.lightIds.length) continue;
      changed = true;
      if (left.length) run.lightIds = left;
      else this.runs.delete(id);
    }
    if (changed && emit) this.changed();
    return changed;
  }

  private changed() {
    this.emit('change', this.list());
  }
}
