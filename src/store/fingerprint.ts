import { expandDataFields } from '../core/expandFields.js';
import { hashString } from '../core/index.js';
import type { CustomDictionaryEntry, FieldSpec } from '../core/index.js';

/** Stable meta snapshot stored next to generated records. */
export interface EntityMeta {
  amount: number;
  fieldsHash: Record<string, string>;
  /** Hash of the entity's `fixtures` array; changes if and only if fixtures are added, removed, or edited. */
  fixturesHash: string;
  /** Hash of the entity's `literal` array; changes if and only if literal records are added, removed, or edited. */
  literalHash: string;
  /** `literal.length` as of this snapshot; the generator needs this on its own (not just the hash) to know which positions to fall back to schema-generated content when `literal` shrinks. */
  literalCount: number;
  /** The seed the data was generated with. Absent in stores written before it was tracked: those are never regenerated over a seed. */
  seed?: string;
  /**
   * Content hash of the dictionaries used inside `object` fields. Separate from
   * `fieldsHash`, which never covered them: folding them in would make every
   * older store look edited and regenerate those fields on upgrade.
   */
  objectPools?: Record<string, string>;
  /** Output names of multi-pick/renamed refs, whose own key is never on a record: needed to strip them once the field is gone from the schema. */
  outputs?: Record<string, string[]>;
  /** Fields `fixtures` pinned, by the record's `_index`: tells such a record from a manual one (both are `_seed: false`) and what to un-pin. */
  pinned?: Record<string, string[]>;
}

/** Deterministic, order-independent serialization of a field spec. */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>).sort();
    const entries = keys.map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Names of `mock/data/*.json` custom dictionaries a field spec references, direct or nested. Those inside an `object` go to `inObject`. */
function collectCustomNames(spec: FieldSpec, out: Set<string>, inObject?: Set<string>): void {
  if (spec.kind === 'custom') out.add(spec.name);
  else if (spec.kind === 'array') collectCustomNames(spec.item, out, inObject);
  else if (spec.kind === 'object') {
    if (inObject) for (const nested of Object.values(spec.fields)) collectCustomNames(nested, inObject, inObject);
  }
  else if (spec.kind === 'conditional') {
    collectCustomNames(spec.then, out, inObject);
    collectCustomNames(spec.else, out, inObject);
  }
}

/**
 * Hash of a single field's spec, plus the content of any `mock/data/*.json`
 * dictionaries it references — so editing a pool's values (not just the
 * field's type/params) invalidates the cache too, instead of silently
 * leaving stale generated values behind.
 */
export function computeFieldFingerprint(
  spec: FieldSpec,
  customDictionaries?: Record<string, readonly CustomDictionaryEntry[]>,
): string {
  const names = new Set<string>();
  collectCustomNames(spec, names);
  return hashString(stableStringify(spec) + poolsContent(names, customDictionaries)).toString(16);
}

function poolsContent(names: ReadonlySet<string>, customDictionaries?: Record<string, readonly CustomDictionaryEntry[]>): string {
  return [...names]
    .sort()
    .map((name) => stableStringify(customDictionaries?.[name] ?? []))
    .join('|');
}

/** Full meta for an entity, ready to compare against a previously stored snapshot. */
export function computeEntityMeta(
  amount: number,
  fields: Record<string, FieldSpec>,
  fixtures?: readonly Record<string, unknown>[],
  literal?: readonly Record<string, unknown>[],
  customDictionaries?: Record<string, readonly CustomDictionaryEntry[]>,
  seed?: string | number,
): EntityMeta {
  const fieldsHash: Record<string, string> = {};
  const outputs: Record<string, string[]> = {};
  const objectPools: Record<string, string> = {};
  for (const [name, spec] of Object.entries(fields)) {
    fieldsHash[name] = computeFieldFingerprint(spec, customDictionaries);
    const inObject = new Set<string>();
    collectCustomNames(spec, new Set(), inObject);
    if (inObject.size > 0) objectPools[name] = hashString(poolsContent(inObject, customDictionaries)).toString(16);
    if (spec.kind === 'crossRef' && (spec.fields || spec.rename)) outputs[name] = expandDataFields({ [name]: spec }).map(([out]) => out);
  }
  const fixturesHash = hashString(stableStringify(fixtures ?? [])).toString(16);
  const literalHash = hashString(stableStringify(literal ?? [])).toString(16);
  return {
    amount,
    fieldsHash,
    fixturesHash,
    literalHash,
    literalCount: literal?.length ?? 0,
    ...(seed !== undefined ? { seed: String(seed) } : {}),
    ...(Object.keys(objectPools).length > 0 ? { objectPools } : {}),
    ...(Object.keys(outputs).length > 0 ? { outputs } : {}),
  };
}
