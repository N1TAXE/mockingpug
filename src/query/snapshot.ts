import { RequestError } from '../core/index.js';
import type { StoredEntity } from '../store/adapter.js';
import { withStoreLock } from '../store/writeLock.js';
import type { QueryContext } from './resolver.js';

/** `{ entity: { meta, records } }` for every entity currently in the store, as downloaded/uploaded by `<MockDevtools>`'s Export/Import buttons. */
export type StoreSnapshot = Record<string, StoredEntity>;

export async function exportSnapshot(ctx: QueryContext): Promise<StoreSnapshot> {
  const snapshot: StoreSnapshot = {};
  for (const entity of Object.keys(ctx.schemas)) {
    const stored = await ctx.store.load(entity);
    if (stored) snapshot[entity] = stored;
  }
  return snapshot;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStoredEntity(value: unknown): value is StoredEntity {
  return isObject(value) && isObject(value.meta) && isObject(value.meta.fieldsHash) && typeof value.meta.amount === 'number' && Array.isArray(value.records) && value.records.every(isObject);
}

/**
 * Restores entities from a previously exported snapshot via `store.save()`,
 * one entity at a time. Only keys matching a schema in `ctx.schemas` are
 * applied — an unrecognized entity name (e.g. a snapshot exported against a
 * different schema version) is silently skipped rather than writing
 * untracked data the rest of mockingpug (reconciliation, orphan detection)
 * doesn't know about. The file is checked as a whole first: a malformed one
 * is rejected (`MP-REQ-004`) without changing anything.
 */
export async function importSnapshot(ctx: QueryContext, snapshot: StoreSnapshot): Promise<void> {
  const known = isObject(snapshot) ? Object.entries(snapshot).filter(([entity]) => Object.hasOwn(ctx.schemas, entity)) : undefined;
  const bad = known?.find(([, data]) => !isStoredEntity(data));
  if (!known || bad) {
    throw new RequestError('MP-REQ-004', `not a mockingpug snapshot${bad ? `: "${bad[0]}" must be { meta, records }` : ''}`, 400);
  }
  await withStoreLock(ctx.store, async () => {
    for (const [entity, data] of known) await ctx.store.save(entity, data);
  });
}
