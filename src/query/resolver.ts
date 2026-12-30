import {
  IncrementCounters,
  RequestError,
  resolveInverseRelation,
  type CustomDictionaryEntry,
  type EntitySchema,
  type Route,
} from '../core/index.js';
// Direct file imports, not the `store/index.js` barrel: it also re-exports
// `FileStoreAdapter` (node:fs), which must never leak into a browser bundle
// for `mockingpug/react` just because it transitively imports `query`.
import { computeEntityMeta } from '../store/fingerprint.js';
import { safeMerge } from '../store/safeMerge.js';
import { withStoreLock } from '../store/writeLock.js';
import type { StoreAdapter, StoredRecord } from '../store/adapter.js';
import {
  buildCustomResolver,
  generateNextRecord,
  isStoredField,
  nextRecordIndex,
  seedIncrementCounters,
  type SchemaBundle,
} from '../generator/index.js';
import type { DocsConfig, PaginationConfig, ResponseConfig, RuntimeConfig } from '../cli/mockConfig.js';
import { filterRecords } from './filter.js';
import type { OneShotOverrides } from './oneShotOverride.js';
import { paginate, type PaginatedResult } from './pagination.js';
import type { RequestBypass } from './requestBypass.js';
import type { RequestLog } from './requestLog.js';
import { BYPASS_QUERY_PARAM } from './runtime.js';
import { searchRecords } from './search.js';
import { sortRecords } from './sort.js';

export const SORT_PARAM = 'sort';
export const SEARCH_PARAM = 'q';
export const SEARCH_FIELDS_PARAM = 'searchFields';

/** Query params with a meaning of their own, never read as a field filter. */
export function reservedParams(ctx: QueryContext): Set<string> {
  return new Set([...Object.values(ctx.pagination.params), SORT_PARAM, SEARCH_PARAM, SEARCH_FIELDS_PARAM, BYPASS_QUERY_PARAM]);
}

export interface QueryContext {
  schemas: SchemaBundle;
  store: StoreAdapter;
  pagination: PaginationConfig;
  seed: string | number;
  /** Endpoint definitions (R5). Omit to let a transport fall back to `defaultRoutes(Object.keys(schemas))` — one full-CRUD resource per table. */
  routes?: Route[];
  /** Response-envelope template applied to `list`/`one`/`mutation` responses; omit for the plain `{data,meta}`/array shape. */
  response?: ResponseConfig;
  customDictionaries?: Record<string, readonly CustomDictionaryEntry[]>;
  /** Synthetic latency/error injection, defaults to disabled (`{errorRate: 0, delay: 0}`) when omitted. */
  runtime?: RuntimeConfig;
  /** Ring buffer of recently-answered requests, read by `<MockDevtools>`'s request log. Omit to disable logging entirely. */
  requestLog?: RequestLog;
  /** Per-entity one-shot fail/delay overrides armed by `<MockDevtools>`, checked before `runtime.errorRate`/`delay`. Omit to disable the feature entirely. */
  oneShotOverrides?: OneShotOverrides;
  /** Controls `<MockDevtools>`'s "API Docs" button/`mpug docs`'s CLI output. Omit to default to enabled, matching `mock.config.js`'s `docs.enabled: true` default. */
  docs?: DocsConfig;
  /** Per-request bypass state (exact `METHOD pathname`, not a stored record's identity) armed by `<MockDevtools>`. Omit to disable the feature entirely. */
  requestBypass?: RequestBypass;
  /**
   * Base URL of a real backend to forward a bypassed request to —
   * `mockingpug/next` only (React/MSW's `passthrough()` doesn't need one; it
   * already knows the absolute URL the browser's own `fetch()` used). Unset
   * means request bypass has nowhere to forward to, so `<MockDevtools>`
   * won't offer the toggle for `mockingpug/next`.
   */
  target?: string;
}

/** What a consumer actually sees: internal bookkeeping fields stripped. */
export type PublicRecord = Record<string, unknown>;

/** Fields a client's request body must never be able to set directly. */
const INTERNAL_KEYS = ['_seed', '_index'] as const;

function stripInternalKeys(body: Record<string, unknown>): Record<string, unknown> {
  const clean = { ...body };
  for (const key of INTERNAL_KEYS) delete clean[key];
  return clean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getEntitySchema(entity: string, ctx: QueryContext): EntitySchema {
  const schema = Object.hasOwn(ctx.schemas, entity) ? ctx.schemas[entity] : undefined;
  if (!schema) {
    throw new RequestError('MP-REQ-001', `unknown entity "${entity}"`, 404);
  }
  return schema;
}

function sanitize(record: StoredRecord): PublicRecord {
  const { _seed, _index, ...rest } = record;
  return rest;
}

/**
 * Adds bare (fieldless) relation fields (`user.posts`) as a lazily computed
 * read-time join, never persisted, always fresh. Takes the whole page at once
 * so each target table is loaded a single time, not once per record.
 */
async function attachBareRelations(entity: string, records: readonly StoredRecord[], ctx: QueryContext): Promise<PublicRecord[]> {
  const results = records.map(sanitize);
  if (records.length === 0) return results;

  for (const [fieldName, spec] of Object.entries(ctx.schemas[entity]?.data ?? {})) {
    if (spec.kind !== 'crossRef' || isStoredField(spec)) continue;
    const targetSchema = ctx.schemas[spec.entity];
    if (!targetSchema) continue;
    const targetRecords = (await ctx.store.load(spec.entity))?.records ?? [];
    records.forEach((record, i) => {
      const matches = resolveInverseRelation(entity, record.id, spec.entity, targetSchema.data, targetRecords);
      results[i]![fieldName] = matches.map((match) => sanitize(match as StoredRecord));
    });
  }

  return results;
}

/** One bare relation of one record, for a transport that joins on demand. `undefined` if the field isn't one. */
export async function resolveBareRelation(
  entity: string,
  record: Readonly<Record<string, unknown>>,
  fieldName: string,
  ctx: QueryContext,
  load: StoreAdapter['load'],
): Promise<PublicRecord[] | undefined> {
  const spec = ctx.schemas[entity]?.data[fieldName];
  if (spec?.kind !== 'crossRef' || isStoredField(spec)) return undefined;
  const target = ctx.schemas[spec.entity];
  if (!target) return undefined;
  const records = (await load(spec.entity))?.records ?? [];
  return resolveInverseRelation(entity, record.id, spec.entity, target.data, records).map((match) => sanitize(match as StoredRecord));
}

export async function listRecords(
  entity: string,
  searchParams: URLSearchParams,
  ctx: QueryContext,
): Promise<PaginatedResult<PublicRecord>> {
  getEntitySchema(entity, ctx);
  const stored = await ctx.store.load(entity);
  const records = (stored?.records ?? []) as StoredRecord[];

  const filtered = filterRecords(records, searchParams, reservedParams(ctx));
  const searched = searchRecords(filtered, searchParams, SEARCH_PARAM, SEARCH_FIELDS_PARAM);
  const sorted = sortRecords(searched, searchParams, SORT_PARAM);

  const { data, meta } = paginate(sorted, searchParams, ctx.pagination);
  return { data: await attachBareRelations(entity, data, ctx), meta };
}

/** Looks up a record by its `id` field. Entities without an `id` field can't use single-record routes. */
export async function getRecordById(entity: string, id: string, ctx: QueryContext): Promise<PublicRecord> {
  getEntitySchema(entity, ctx);
  const stored = await ctx.store.load(entity);
  const record = (stored?.records as StoredRecord[] | undefined)?.find((r) => String(r.id) === id);
  if (!record) {
    throw new RequestError('MP-REQ-002', `"${entity}" with id "${id}" not found`, 404);
  }
  return (await attachBareRelations(entity, [record], ctx))[0]!;
}

/**
 * Creates a new record: generates a fully-formed one (every schema field,
 * including a resolved field-level cross-ref) at the next stable index, then
 * lets the request body override any fields on top via safe-merge, so a
 * minimal `POST` body still yields a complete, valid-shaped record.
 */
export async function createRecord(entity: string, body: unknown, ctx: QueryContext): Promise<PublicRecord> {
  const schema = getEntitySchema(entity, ctx);
  return withStoreLock(ctx.store, async () => {
    const stored = await ctx.store.load(entity);
    const records = (stored?.records ?? []) as StoredRecord[];
    const meta = stored?.meta ?? computeEntityMeta(schema.amount, schema.data, schema.fixtures, schema.literal, ctx.customDictionaries, ctx.seed);
    const generated = await generateForInsert(entity, records, ctx, async (target) => (await ctx.store.load(target))?.records ?? []);

    const patch = isPlainRecord(body) ? stripInternalKeys(body) : {};
    const created: StoredRecord = { ...safeMerge(generated, patch), _seed: false, _index: generated._index };

    await ctx.store.save(entity, { meta, records: [...records, created] });
    return (await attachBareRelations(entity, [created], ctx))[0]!;
  });
}

/** A fully-formed generated record to append to `records`; shared by `POST` and an action's `insert` effect. */
export async function generateForInsert(
  entity: string,
  records: readonly StoredRecord[],
  ctx: QueryContext,
  loadTarget: (target: string) => Promise<readonly StoredRecord[]>,
): Promise<StoredRecord> {
  const { data } = getEntitySchema(entity, ctx);
  const increments = new IncrementCounters();
  seedIncrementCounters(entity, data, records, increments);
  const resolveCustom = buildCustomResolver(ctx.customDictionaries ?? {});
  return generateNextRecord(entity, records, nextRecordIndex(records), data, ctx.seed, increments, resolveCustom, loadTarget);
}

/** Full or partial update. Merges the body over the existing record via safe-merge, preserving `_seed`/`_index`. */
export async function updateRecord(entity: string, id: string, body: unknown, ctx: QueryContext): Promise<PublicRecord> {
  getEntitySchema(entity, ctx);
  return withStoreLock(ctx.store, async () => {
    const stored = await ctx.store.load(entity);
    const records = (stored?.records ?? []) as StoredRecord[];
    const index = records.findIndex((r) => String(r.id) === id);
    if (index === -1) {
      throw new RequestError('MP-REQ-002', `"${entity}" with id "${id}" not found`, 404);
    }

    const patch = isPlainRecord(body) ? stripInternalKeys(body) : {};
    const updated = safeMerge(records[index]!, patch) as StoredRecord;
    const nextRecords = [...records];
    nextRecords[index] = updated;

    await ctx.store.save(entity, { meta: stored!.meta, records: nextRecords });
    return (await attachBareRelations(entity, [updated], ctx))[0]!;
  });
}

export async function deleteRecord(entity: string, id: string, ctx: QueryContext): Promise<void> {
  getEntitySchema(entity, ctx);
  await withStoreLock(ctx.store, async () => {
    const stored = await ctx.store.load(entity);
    const records = (stored?.records ?? []) as StoredRecord[];
    const index = records.findIndex((r) => String(r.id) === id);
    if (index === -1) {
      throw new RequestError('MP-REQ-002', `"${entity}" with id "${id}" not found`, 404);
    }

    const nextRecords = [...records];
    nextRecords.splice(index, 1);
    await ctx.store.save(entity, { meta: stored!.meta, records: nextRecords });
  });
}
