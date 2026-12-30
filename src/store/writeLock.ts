import type { StoreAdapter } from './adapter.js';

// Kept on the store object under a global symbol, not in module state: every
// package entry bundles its own copy of this module, and they share one store.
const QUEUE = Symbol.for('mockingpug.writeQueue');

/**
 * Runs `task` after every earlier locked task on the same store has finished,
 * so two overlapping load → change → save cycles can't drop each other's
 * writes. Not reentrant: a task must not take the lock again.
 *
 * ponytail: one queue per store, in one process. Per-table queues if writes
 * ever get slow; a file lock if several processes must share `.mockingpug/db`.
 */
export function withStoreLock<T>(store: StoreAdapter, task: () => Promise<T>): Promise<T> {
  const host = store as { [QUEUE]?: Promise<unknown> };
  const run = (host[QUEUE] ?? Promise.resolve()).then(task, task);
  host[QUEUE] = run;
  return run;
}
