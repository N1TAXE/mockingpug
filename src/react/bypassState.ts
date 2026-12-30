/**
 * Runtime bypass state: a per-page singleton `Set` of entity
 * names currently opted out of mocking. `mockingpug.bypass('user')` lets a
 * specific entity's real backend answer (via MSW's `passthrough()`) while
 * everything else stays mocked, without restarting the worker or touching
 * the schema file. Complements (doesn't replace) the static, schema-level
 * `EntitySchema.bypass` flag; either one is enough to bypass an entity.
 *
 * Lives on `globalThis`, not in this module: each package entry
 * (`mockingpug/vue`, `/vue/client`, `/devtools-core`, …) bundles its own copy
 * of the module, and a panel from one entry must control handlers from another.
 */
const shared = globalThis as { [key: symbol]: Set<string> | undefined };
const bypassedEntities = (shared[Symbol.for('mockingpug.bypassedEntities')] ??= new Set<string>());

export function bypass(entity: string): void {
  bypassedEntities.add(entity);
}

export function unbypass(entity: string): void {
  bypassedEntities.delete(entity);
}

export function isRuntimeBypassed(entity: string): boolean {
  return bypassedEntities.has(entity);
}

/** Test-only: clears all runtime bypass state so test cases don't leak into each other. */
export function resetBypassState(): void {
  bypassedEntities.clear();
}
