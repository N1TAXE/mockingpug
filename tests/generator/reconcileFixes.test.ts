import { describe, expect, it } from 'vitest';
import { generateAll, type SchemaBundle } from '../../src/generator/orchestrator.js';
import { parseEntitySchema, type CustomDictionaryEntry } from '../../src/core/index.js';
import { MemoryStoreAdapter } from '../../src/store/index.js';

type Table = { amount: number; data: Record<string, unknown>; fixtures?: unknown[]; literal?: unknown[] };
type Dictionaries = Record<string, CustomDictionaryEntry[]>;

/** A store plus a `generate` for raw schema files, returning the records of every table. */
function project(dictionaries: Dictionaries = {}) {
  const store = new MemoryStoreAdapter();
  const run = async (tables: Record<string, Table>, seed = 's', dicts = dictionaries) => {
    const schemas: SchemaBundle = {};
    for (const [name, raw] of Object.entries(tables)) schemas[name] = parseEntitySchema(name, name, structuredClone(raw), Object.keys(dicts));
    const summary = await generateAll(schemas, store, { seed, customDictionaries: dicts });
    const rows: Record<string, Record<string, unknown>[]> = {};
    for (const name of Object.keys(tables)) rows[name] = structuredClone((await store.load(name))!.records);
    return { rows, skipped: Object.fromEntries(summary.entities.map((e) => [e.entity, e.skipped])) };
  };
  /** Rewrites a stored table's meta to what 2.0.0 wrote. */
  const downgrade = async (entity: string) => {
    const { meta, records } = (await store.load(entity))!;
    const { seed, outputs, pinned, objectPools, ...old } = meta;
    void [seed, outputs, pinned, objectPools];
    await store.save(entity, { meta: old, records });
  };
  const patch = async (entity: string, index: number, values: Record<string, unknown>) => {
    const { meta, records } = (await store.load(entity))!;
    await store.save(entity, { meta, records: records.map((r, i) => (i === index ? { ...r, ...values } : r)) });
  };
  const add = async (entity: string, values: Record<string, unknown>) => {
    const { meta, records } = (await store.load(entity))!;
    await store.save(entity, { meta, records: [...records, { ...values, _seed: false, _index: records.length }] });
  };
  return { store, run, downgrade, patch, add };
}

describe('references follow their targets', () => {
  const tables = (users: number, id = 'number.increment') => ({
    user: { amount: users, data: { id, name: 'lorem' } },
    post: {
      amount: 30,
      data: {
        id: 'number.increment',
        author: 'data.user.id',
        readers: 'array[data.user.id].3',
        info: { kind: 'ref', entity: 'user', fields: { authorName: 'name' } },
      },
    },
  });

  it('re-picks only the references whose target was trimmed away', async () => {
    const p = project();
    const before = (await p.run(tables(20))).rows.post!;
    const { rows } = await p.run(tables(5));
    const ids = rows.user!.map((u) => u.id);
    const names = rows.user!.map((u) => u.name);
    rows.post!.forEach((post, i) => {
      expect(ids).toContain(post.author);
      expect(ids).toEqual(expect.arrayContaining(post.readers as unknown[]));
      expect(names).toContain(post.authorName);
      if (ids.includes(before[i]!.author)) expect(post.author).toBe(before[i]!.author);
    });
  });

  it('re-picks references when the target field gets another type', async () => {
    const p = project();
    await p.run(tables(5));
    const { rows } = await p.run(tables(5, 'uuid'));
    const ids = rows.user!.map((u) => u.id);
    for (const post of rows.post!) expect(ids).toContain(post.author);
  });

  it('leaves records the user created, and references broken by the user, alone', async () => {
    const p = project();
    await p.run(tables(20));
    await p.add('post', { id: 99, author: 20, readers: [20] });
    await p.patch('post', 0, { author: 777 });
    const { rows } = await p.run(tables(5));
    expect(rows.post!.at(-1)).toMatchObject({ id: 99, author: 20, readers: [20] });
    expect(rows.post![0]!.author).toBe(777);
  });

  it('keeps a !unique relation one-to-one when targets are replaced', async () => {
    const p = project();
    const t = (id: string) => ({ user: { amount: 4, data: { id } }, profile: { amount: 4, data: { userId: 'data.user.id!unique' } } });
    await p.run(t('number.increment'));
    const { rows } = await p.run(t('uuid'));
    expect(rows.profile!.map((r) => r.userId)).toEqual(rows.user!.map((u) => u.id));
  });
});

describe('seed', () => {
  const tables = { user: { amount: 4, data: { id: 'number.increment', name: 'lorem' } }, post: { amount: 4, data: { author: 'data.user.name' } } };

  it('a changed seed gives the same data as a fresh run with it', async () => {
    const p = project();
    await p.run(tables, 'a');
    expect((await p.run(tables, 'b')).rows).toEqual((await project().run(tables, 'b')).rows);
    expect((await p.run(tables, 'b')).skipped).toEqual({ user: true, post: true });
  });

  it('does not touch records the user created', async () => {
    const p = project();
    await p.run(tables, 'a');
    await p.add('user', { id: 50, name: 'Mine' });
    expect((await p.run(tables, 'b')).rows.user!.at(-1)).toMatchObject({ id: 50, name: 'Mine' });
  });

  it('a store without a recorded seed is kept, and tracked from then on', async () => {
    const p = project();
    const before = (await p.run(tables, 'a')).rows;
    await p.downgrade('user');
    await p.downgrade('post');
    expect((await p.run(tables, 'b')).rows).toEqual(before);
    expect((await p.run(tables, 'c')).rows).not.toEqual(before);
  });
});

describe('fields computed from other fields', () => {
  it('slugify and conditionals follow a changed source', async () => {
    const p = project();
    const t = (title: string, status: string) => ({
      post: { amount: 5, data: { title, slug: 'slugify[title,-]', status, publishedAt: { when: { status: 'live' }, then: 'date.past', else: null } } },
    });
    await p.run(t('lorem.10', 'enum[draft]'));
    const { rows } = await p.run(t('username.FS', 'enum[live]'));
    for (const post of rows.post!) {
      expect(post.slug).toBe((post.title as string).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''));
      expect(post.publishedAt).not.toBeNull();
    }
  });
});

describe('leftovers', () => {
  const user = { amount: 3, data: { id: 'number.increment', name: 'lorem', email: 'email' } };

  it('a removed or narrowed multi-pick takes its outputs with it', async () => {
    const p = project();
    const post = (extra: Record<string, unknown>) => ({ user, post: { amount: 3, data: { key: 'uuid', ...extra } } });
    await p.run(post({ who: 'data.user.[name,email,id]', ref: { kind: 'ref', entity: 'user', fields: { uid: 'id' } } }));
    const narrowed = (await p.run(post({ who: 'data.user.[name,id]' }))).rows.post!;
    expect(Object.keys(narrowed[0]!).sort()).toEqual(['_index', '_seed', 'id', 'key', 'name']);
    const removed = (await p.run(post({}))).rows.post!;
    expect(Object.keys(removed[0]!).sort()).toEqual(['_index', '_seed', 'key']);
  });

  it('a lifted fixture gives the generated value back', async () => {
    const p = project();
    const pristine = (await project().run({ user })).rows.user!;
    await p.run({ user: { ...user, fixtures: [{ name: 'Pinned', extra: 1 }, { email: 'a@b.c' }] } });
    expect((await p.run({ user: { ...user, fixtures: [{}, { email: 'a@b.c' }] } })).rows.user![0]).toEqual(pristine[0]);
    expect((await p.run({ user })).rows.user).toEqual(pristine);
  });
});

describe('nested objects', () => {
  const tables = (amount: number) => ({ item: { amount, data: { meta: { deep: { no: 'number.increment' }, role: 'role' } } } });
  const nos = (rows: Record<string, unknown>[]) => rows.map((r) => (r.meta as { deep: { no: number } }).deep.no);
  const roles = (rows: Record<string, unknown>[]) => new Set(rows.map((r) => (r.meta as { role: string }).role));

  it('an increment continues instead of repeating', async () => {
    const p = project({ role: [{ value: 'A' }] });
    await p.run(tables(2));
    expect(nos((await p.run(tables(4))).rows.item!)).toEqual([1, 2, 3, 4]);
  });

  it('an edited dictionary is noticed, but not on the first run over an older store', async () => {
    const p = project({ role: [{ value: 'A' }] });
    await p.run(tables(2));
    expect(roles((await p.run(tables(2), 's', { role: [{ value: 'B' }] })).rows.item!)).toEqual(new Set(['B']));
    await p.downgrade('item');
    expect((await p.run(tables(2), 's', { role: [{ value: 'C' }] })).skipped.item).toBe(true);
    expect(roles((await p.run(tables(2), 's', { role: [{ value: 'D' }] })).rows.item!)).toEqual(new Set(['D']));
  });
});
