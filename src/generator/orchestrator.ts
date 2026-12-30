import { expandDataFields } from '../core/expandFields.js';
import {
  IncrementCounters,
  topologicalOrder,
  validateEntitiesExist,
  type CustomDictionaryEntry,
  type EntitySchema,
  type FieldSpec,
} from '../core';
// Deliberately importing from specific store files, not the `store/index.js`
// barrel: that barrel also re-exports `FileStoreAdapter` (a `node:fs`
// consumer), and a browser bundle for `mockingpug/react` must never end up
// pulling in Node built-ins transitively just because it imports `generator`
//.
// Import from specific store files, NOT the `store/index.js` barrel: that
// barrel re-exports `FileStoreAdapter` (node:fs/promises + node:path), which
// would then be pulled into `mockingpug/react`'s browser bundle transitively
// through `generateAll` (R9). These files are node-free.
import { computeEntityMeta, type EntityMeta } from '../store/fingerprint.js';
import { findOrphanEntities, isNoopPlan, planReconciliation } from '../store/reconcile.js';
import { safeMerge } from '../store/safeMerge.js';
import type { StoreAdapter, StoredEntity, StoredRecord } from '../store/adapter.js';
import { withStoreLock } from '../store/writeLock.js';
import {
  buildCustomResolver,
  generateFullRecord,
  generateStoredFieldEntries,
  generateNextRecord,
  isStoredField,
  nextRecordIndex,
  pinFreeUniqueTarget,
  seedIncrementCounters,
} from './recordGenerator.js';

/** Everything the orchestrator needs to know about one entity's schema. */
export type SchemaBundle = Record<string, EntitySchema>;

/** Projects a `SchemaBundle` down to the `SchemaMap` shape `core`'s graph functions expect. */
export function toSchemaMap(schemas: SchemaBundle): Record<string, Record<string, FieldSpec>> {
  const fieldsByEntity: Record<string, Record<string, FieldSpec>> = {};
  for (const [entity, schema] of Object.entries(schemas)) {
    fieldsByEntity[entity] = schema.data;
  }
  return fieldsByEntity;
}

export interface GenerateAllOptions {
  seed: string | number;
  /** `mock/data/*.json` dictionaries, keyed by custom type name (e.g. "role"). */
  customDictionaries?: Record<string, readonly CustomDictionaryEntry[]>;
}

export interface EntitySummary {
  entity: string;
  skipped: boolean;
  recordCount: number;
}

export interface GenerateAllSummary {
  entities: EntitySummary[];
  /** Entities found in the store but no longer present in `schemas`. */
  orphanEntities: string[];
}

/**
 * Drops `removeCount` records, preferring schema-generated ones (`_seed !==
 * false`) from the tail first, only falling back to removing manual
 * mutations if there aren't enough generated records left.
 */
function trimRecords(records: StoredRecord[], removeCount: number): StoredRecord[] {
  if (removeCount <= 0) return records;
  const kept = [...records];
  let remaining = removeCount;

  for (let i = kept.length - 1; i >= 0 && remaining > 0; i--) {
    if (kept[i]!._seed !== false) {
      kept.splice(i, 1);
      remaining--;
    }
  }
  while (remaining > 0 && kept.length > 0) {
    kept.pop();
    remaining--;
  }
  return kept;
}

const FIXTURE_INTERNAL_KEYS = ['_seed', '_index'] as const;

/**
 * Overlays `fixtures` positionally onto `records` (index 0 onto record 0,
 * and so on) after every other reconciliation step, so a fixture's declared
 * fields always win regardless of what generation or backfill just did to
 * that slot. Fields a fixture doesn't mention are left as whatever the
 * generator produced. Runs unconditionally (it's idempotent and cheap); the
 * caller only needs `fixturesChanged` to decide whether to skip this
 * entity's reconciliation pass entirely.
 *
 * Returns the fields it pinned, by `_index`, for `EntityMeta.pinned`. A
 * manual record that ended up at a fixture's position isn't listed: it stays
 * the user's.
 */
function applyFixtures(
  records: StoredRecord[],
  fixtures: readonly Record<string, unknown>[] | undefined,
  isManual: (record: StoredRecord) => boolean,
): Record<string, string[]> {
  const pinned: Record<string, string[]> = {};
  if (!fixtures) return pinned;
  for (let i = 0; i < fixtures.length && i < records.length; i++) {
    const patch = { ...fixtures[i] };
    for (const key of FIXTURE_INTERNAL_KEYS) delete patch[key];
    // Sparse fixtures: an empty patch pins nothing. Leave the generated record
    // as-is and DON'T mark it `_seed: false`, so trimming on a lower `amount`
    // still treats it as generated (R11). Lets `fixtures: [{}, {}, …, {…}]`
    // pin only row N without pinning every earlier row.
    if (Object.keys(patch).length === 0) continue;
    if (!isManual(records[i]!)) pinned[String(records[i]!._index)] = Object.keys(patch);
    records[i] = { ...safeMerge(records[i]!, patch), _seed: false, _index: records[i]!._index };
  }
  return pinned;
}

/** `EntityMeta.pinned` for a store written before it was tracked. Known only while the fixtures are still the ones applied back then. */
function inferPinned(previous: StoredEntity, current: EntityMeta, fixtures: readonly Record<string, unknown>[] = []): Record<string, string[]> {
  if (previous.meta.fixturesHash !== current.fixturesHash) return {};
  return Object.fromEntries(
    fixtures.flatMap((patch, i) => {
      const record = previous.records[i];
      const keys = Object.keys(patch);
      return record && record._seed === false && record._index === i && keys.length > 0 ? [[String(i), keys]] : [];
    }),
  );
}

/** True if a field's value is computed from one of the sibling `fields` (`slugify` source, conditional `when`). */
function dependsOn(spec: FieldSpec, fields: ReadonlySet<string>): boolean {
  if (spec.kind === 'slugify') return fields.has(spec.field);
  if (spec.kind !== 'conditional') return false;
  return Object.keys(spec.when).some((f) => fields.has(f)) || dependsOn(spec.then, fields) || dependsOn(spec.else, fields);
}

/** `seeds` plus every field computed from them. One pass is enough: a source is always declared before its dependents. */
function withDependents(data: Record<string, FieldSpec>, seeds: Iterable<string>): Set<string> {
  const fields = new Set(seeds);
  for (const [name, spec] of Object.entries(data)) if (dependsOn(spec, fields)) fields.add(name);
  return fields;
}

/**
 * Tells whether a ref's value was on its target before this pass and no longer
 * is. Only values this pass removed count: a reference left dangling by a
 * `DELETE` the user made is their test state, not something to repair.
 */
function removedTargets(before: ReadonlyMap<string, readonly StoredRecord[]>, after: ReadonlyMap<string, readonly StoredRecord[]>) {
  const cache = new Map<string, Set<string>>();
  const key = (values: unknown[]): string => JSON.stringify(values);
  const isRemoved = (entity: string, fields: readonly string[], values: unknown[]): boolean => {
    const old = before.get(entity);
    if (!old) return false;
    const cacheKey = key([entity, ...fields]);
    let removed = cache.get(cacheKey);
    if (!removed) {
      const read = (r: StoredRecord): string => key(fields.map((f) => r[f]));
      removed = new Set(old.map(read));
      for (const r of after.get(entity) ?? []) removed.delete(read(r));
      cache.set(cacheKey, removed);
    }
    return removed.has(key(values));
  };

  return function pointsAtRemoved(fieldName: string, spec: FieldSpec, record: StoredRecord): boolean {
    const value = record[fieldName];
    if (spec.kind === 'conditional') return pointsAtRemoved(fieldName, spec.then, record) || pointsAtRemoved(fieldName, spec.else, record);
    if (spec.kind === 'array' && spec.item.kind === 'crossRef' && spec.item.field !== undefined && Array.isArray(value)) {
      const { entity, field } = spec.item;
      return value.some((v) => isRemoved(entity, [field], [v]));
    }
    if (spec.kind !== 'crossRef') return false;
    if (spec.rename) return isRemoved(spec.entity, Object.values(spec.rename), Object.keys(spec.rename).map((out) => record[out]));
    if (spec.fields) return isRemoved(spec.entity, spec.fields, spec.fields.map((f) => record[f]));
    return spec.field !== undefined && isRemoved(spec.entity, [spec.field], [value]);
  };
}

const LITERAL_INTERNAL_KEYS = ['_seed', '_index'] as const;

/**
 * Places `literal` records verbatim at the head of `records` (index 0..N-1),
 * overwriting whatever is there (unlike `applyFixtures`, this is a full
 * replacement, not a patch) and extending the array if it's currently
 * shorter than `literal.length`. Called twice per entity per pass: once
 * before increment-counter seeding, so a literal's manually-set values
 * (e.g. a `number.increment` id) are respected by records generated in the
 * very same pass rather than one pass later; and again at the very end,
 * to restore literal content in case a field-backfill loop touched those
 * same slots in between.
 */
function applyLiteral(records: StoredRecord[], literal: readonly Record<string, unknown>[] | undefined): void {
  if (!literal || literal.length === 0) return;
  for (let i = 0; i < literal.length; i++) {
    const entry = { ...literal[i] };
    for (const key of LITERAL_INTERNAL_KEYS) delete entry[key];
    records[i] = { ...entry, _seed: false, _index: i };
  }
}

/**
 * Runs schema-parsing -> dependency graph -> reconciliation -> generation
 * for an entire project in one pass, persisting the result through `store`.
 * This is the glue between `core` (pure parsing/generation/graph) and
 * `store` (persistence/reconciliation decisions).
 */
export function generateAll(
  schemas: SchemaBundle,
  store: StoreAdapter,
  options: GenerateAllOptions,
): Promise<GenerateAllSummary> {
  return withStoreLock(store, () => reconcileAll(schemas, store, options));
}

async function reconcileAll(
  schemas: SchemaBundle,
  store: StoreAdapter,
  options: GenerateAllOptions,
): Promise<GenerateAllSummary> {
  const fieldsByEntity = toSchemaMap(schemas);

  validateEntitiesExist(fieldsByEntity);
  const order = topologicalOrder(fieldsByEntity);

  const generatedRecords = new Map<string, StoredRecord[]>();
  const resolveTargetRecords = (entity: string): StoredRecord[] => generatedRecords.get(entity) ?? [];
  const entitySummaries: EntitySummary[] = [];
  const customDictionaries = options.customDictionaries ?? {};
  /** Records as they were before this pass, for entities it changed. */
  const before = new Map<string, StoredRecord[]>();

  for (const entity of order) {
    const schema = schemas[entity]!;
    const previous = await store.load(entity);
    const currentMeta = computeEntityMeta(schema.amount, schema.data, schema.fixtures, schema.literal, customDictionaries, options.seed);
    const plan = planReconciliation(previous?.meta, currentMeta);

    const previousPinned = previous ? (previous.meta.pinned ?? inferPinned(previous, currentMeta, schema.fixtures)) : {};
    /** A record the user created. Fixture rows are `_seed: false` too, but they belong to the schema. */
    const isManual = (record: StoredRecord): boolean => record._seed === false && !Object.hasOwn(previousPinned, String(record._index));
    const pointsAtRemoved = removedTargets(before, generatedRecords);
    const brokenRefs = (record: StoredRecord): string[] =>
      isManual(record) ? [] : Object.keys(schema.data).filter((field) => pointsAtRemoved(field, schema.data[field]!, record));

    if (!plan.isNewEntity && isNoopPlan(plan) && !previous!.records.some((record) => brokenRefs(record).length > 0)) {
      const records = previous!.records;
      generatedRecords.set(entity, records);
      // Start tracking on a store from an older version. The data itself stays as it is.
      if (previous!.meta.seed === undefined) {
        const pinned = Object.keys(previousPinned).length > 0 ? { pinned: previousPinned } : {};
        await store.save(entity, { meta: { ...currentMeta, ...pinned }, records });
      }
      entitySummaries.push({ entity, skipped: true, recordCount: records.length });
      continue;
    }

    const increments = new IncrementCounters();
    const resolveCustom = buildCustomResolver(customDictionaries);

    let records: StoredRecord[] = plan.isNewEntity ? [] : [...previous!.records];
    if (previous) before.set(entity, records.map((record) => ({ ...record })));

    // Literal records occupy the head of the set. Place them before seeding
    // increment counters so their manually-set values (e.g. a
    // `number.increment` id) are already accounted for when generating the
    // rest of this same pass, not one pass later. `applyLiteral` only
    // extends the array when it's currently shorter than `literal.length`
    // (typically just a brand-new entity, or literal growing past the
    // previous total) — `literalGrowth` captures exactly that extension, so
    // it can be netted out of the generate/trim count below without
    // otherwise touching `plan.amountDelta`'s semantics (a pure `amount`
    // diff, still correct as-is even in the presence of extra manual
    // records beyond `amount`, per the existing amount-decrease/manual-record
    // reconciliation test).
    const lengthBeforeLiteral = records.length;
    applyLiteral(records, schema.literal);
    const literalGrowth = records.length - lengthBeforeLiteral;

    // `literal` shrinking (fewer entries than last pass) leaves stale
    // literal content sitting at the now-uncovered positions — `applyLiteral`
    // above only ever touches 0..literal.length-1, never rolls a position
    // back to schema-generated. Regenerate those positions from scratch here
    // so they rejoin normal generation instead of keeping frozen literal
    // values forever.
    const previousLiteralCount = previous?.meta.literalCount ?? 0;
    const currentLiteralCount = schema.literal?.length ?? 0;
    if (currentLiteralCount < previousLiteralCount) {
      for (let i = currentLiteralCount; i < previousLiteralCount && i < records.length; i++) {
        records[i] = await generateFullRecord(
          entity,
          i,
          schema.data,
          options.seed,
          increments,
          resolveCustom,
          resolveTargetRecords,
        );
      }
    }

    seedIncrementCounters(entity, schema.data, records, increments);

    const generateDelta = plan.amountDelta - literalGrowth;

    if (generateDelta < 0) {
      records = trimRecords(records, -generateDelta);
    }

    // Strip what no field of the schema produces any more: removed fields, and
    // outputs dropped from a multi-pick (its own key is never on a record).
    const produced = new Set(expandDataFields(schema.data).map(([name]) => name));
    const previousOutputs = previous?.meta.outputs ?? {};
    const stale = [...plan.removedFields, ...plan.changedFields]
      .flatMap((field) => previousOutputs[field] ?? (plan.removedFields.includes(field) ? [field] : []))
      .filter((name) => !produced.has(name));
    for (const name of stale) {
      for (const record of records) delete record[name];
    }

    // What to regenerate on each record. Schema edits apply to all of them;
    // everything that follows from an edit elsewhere (another seed, a target
    // that's gone, a source field, a lifted fixture) only to generated ones.
    const edited = new Set([...plan.changedFields, ...plan.addedFields]);
    // An increment doesn't depend on the seed, and renumbering would break references for nothing.
    const seeded = plan.seedChanged
      ? Object.keys(schema.data).filter((f) => !(schema.data[f]!.kind === 'number' && (schema.data[f] as { mode?: string }).mode === 'increment'))
      : [];
    const ownerOf = new Map(Object.keys(schema.data).flatMap((field) => expandDataFields({ [field]: schema.data[field]! }).map(([name]) => [name, field] as const)));
    const unpin = (record: StoredRecord): string[] => {
      const was = previousPinned[String(record._index)];
      if (!was || !plan.fixturesChanged) return [];
      record._seed = true; // applyFixtures() marks it again if it's still pinned
      const lifted = was.filter((name) => !Object.hasOwn(schema.fixtures?.[records.indexOf(record)] ?? {}, name));
      for (const name of lifted) if (!ownerOf.has(name)) delete record[name];
      return lifted.flatMap((name) => ownerOf.get(name) ?? []);
    };

    const regenerate = new Map<StoredRecord, ReadonlySet<string>>();
    for (const record of plan.isNewEntity ? [] : records) {
      // Literal positions (index 0..literalCount-1) are set verbatim by
      // applyLiteral and must never hit the generator: doing so wastes
      // `number.increment` counters and dictionary `max` on values that get
      // immediately overwritten (R14). Skip them here.
      if ((record._index as number) < currentLiteralCount) continue;
      regenerate.set(
        record,
        isManual(record) ? edited : withDependents(schema.data, [...edited, ...seeded, ...brokenRefs(record), ...unpin(record)]),
      );
    }

    for (const [fieldName, spec] of Object.entries(schema.data)) {
      if (!isStoredField(spec)) continue;
      for (const [record, fields] of regenerate) {
        if (!fields.has(fieldName)) continue;
        const index = record._index as number;
        const targetCount = spec.kind === 'crossRef' && spec.unique ? resolveTargetRecords(spec.entity).length : Infinity;
        const entries = await generateStoredFieldEntries(
          entity,
          index,
          fieldName,
          index < targetCount ? spec : await pinFreeUniqueTarget(fieldName, spec, index, records, resolveTargetRecords),
          options.seed,
          increments,
          resolveCustom,
          resolveTargetRecords,
          record,
        );
        Object.assign(record, entries);
      }
    }

    if (generateDelta > 0) {
      const startIndex = nextRecordIndex(records);
      for (let i = 0; i < generateDelta; i++) {
        records.push(
          await generateNextRecord(
            entity,
            records,
            startIndex + i,
            schema.data,
            options.seed,
            increments,
            resolveCustom,
            resolveTargetRecords,
          ),
        );
      }
    }

    // Reapplied: the changed/added-field backfill loop above iterates over
    // every record unconditionally, including literal-covered slots, and
    // would otherwise clobber their curated values with generated ones.
    applyLiteral(records, schema.literal);
    const pinned = applyFixtures(records, schema.fixtures, isManual);

    generatedRecords.set(entity, records);
    await store.save(entity, { meta: { ...currentMeta, ...(Object.keys(pinned).length > 0 ? { pinned } : {}) }, records });
    entitySummaries.push({ entity, skipped: false, recordCount: records.length });
  }

  const orphanEntities = findOrphanEntities(await store.listEntities(), Object.keys(schemas));

  return { entities: entitySummaries, orphanEntities };
}
