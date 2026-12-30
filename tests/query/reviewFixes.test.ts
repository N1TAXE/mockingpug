import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../../src/cli/mockConfig.js';
import { defaultResourceRoute, matchRoute, type Route } from '../../src/core/routes.js';
import type { EntitySchema } from '../../src/core/index.js';
import { parseFieldValue } from '../../src/core/conditional.js';
import { generateAll, type SchemaBundle } from '../../src/generator/index.js';
import { serveRoute } from '../../src/query/index.js';
import { createRecord, deleteRecord, listRecords, updateRecord, type QueryContext } from '../../src/query/resolver.js';
import { MemoryStoreAdapter } from '../../src/store/memoryAdapter.js';

function table(name: string, amount: number, data: Record<string, unknown>, extra: Partial<EntitySchema> = {}): SchemaBundle {
  const parsed = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, parseFieldValue(v, { knownCustomTypes: [] }, name)]));
  return { [name]: { name, file: 'x', amount, data: parsed, ...extra } };
}

async function setup(schemas: SchemaBundle, routes: Route[] = []): Promise<{ ctx: QueryContext; call: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }> }> {
  const store = new MemoryStoreAdapter();
  await generateAll(schemas, store, { seed: 's' });
  const ctx: QueryContext = { schemas, store, pagination: DEFAULT_CONFIG.pagination, seed: 's', routes };
  const call = async (method: string, path: string, body?: unknown) => {
    const url = new URL(`http://x/api${path}`);
    const match = matchRoute(method, url.pathname, routes)!;
    const res = await serveRoute(match, new Request(url, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }), ctx);
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : undefined };
  };
  return { ctx, call };
}

const count = async (ctx: QueryContext, entity: string) => (await ctx.store.load(entity))!.records.length;
const orderRows = [
  { id: 1, status: 'paid', userId: 1 },
  { id: 2, status: 'paid', userId: 1 },
  { id: 3, status: 'new', userId: 2 },
  { id: 4, status: 'refunded' },
];
const orders = () => table('orders', 4, { id: 'number.increment', status: 'lorem', userId: 'number' }, { literal: orderRows });

describe('concurrent writes', () => {
  it('parallel creates, updates and deletes all survive', async () => {
    const { ctx } = await setup(table('user', 2, { id: 'number.increment', name: 'lorem' }));
    await Promise.all([
      ...Array.from({ length: 5 }, () => createRecord('user', {}, ctx)),
      updateRecord('user', '1', { name: 'kept' }, ctx),
      deleteRecord('user', '2', ctx),
    ]);
    const { records } = (await ctx.store.load('user'))!;
    expect(records.map((r) => r.id)).toEqual([1, 3, 4, 5, 6, 7]);
    expect(records[0]!.name).toBe('kept');
  });

  it('parallel actions all survive, and a failed write does not block the next one', async () => {
    const { ctx, call } = await setup(orders(), [
      { id: 'a', kind: 'action', method: 'POST', path: '/orders', effects: [{ op: 'insert', table: 'orders' }], respond: { status: 201, body: {} } },
    ]);
    await expect(deleteRecord('orders', 'nope', ctx)).rejects.toThrow();
    await Promise.all(Array.from({ length: 5 }, () => call('POST', '/orders')));
    expect(await count(ctx, 'orders')).toBe(9);
  });
});

describe('index of a new record', () => {
  it('never repeats a uuid after a delete', async () => {
    const { ctx } = await setup(table('user', 5, { id: 'uuid' }));
    const second = String((await ctx.store.load('user'))!.records[1]!.id);
    await deleteRecord('user', second, ctx);
    await createRecord('user', {}, ctx);
    const ids = (await ctx.store.load('user'))!.records.map((r) => r.id);
    expect(new Set(ids).size).toBe(5);
  });

  it('never repeats a uuid when amount grows after a delete', async () => {
    const { ctx } = await setup(table('user', 5, { id: 'uuid' }));
    await deleteRecord('user', String((await ctx.store.load('user'))!.records[1]!.id), ctx);
    await generateAll(table('user', 8, { id: 'uuid' }), ctx.store, { seed: 's' });
    const ids = (await ctx.store.load('user'))!.records.map((r) => r.id);
    expect(ids).toHaveLength(7);
    expect(new Set(ids).size).toBe(7);
  });

  it('a !unique ref takes the target freed by the delete', async () => {
    const { ctx } = await setup({ ...table('user', 3, { id: 'number.increment' }), ...table('profile', 3, { id: 'uuid', userId: 'data.user.id!unique' }) });
    const profiles = (await ctx.store.load('profile'))!.records;
    await deleteRecord('profile', String(profiles[1]!.id), ctx);
    expect((await createRecord('profile', {}, ctx)).userId).toBe(2);
  });
});

describe('query params bound by a `where`', () => {
  it('list: a param whose name is not the field name still matches', async () => {
    const { call } = await setup(orders(), [{ id: 'l', kind: 'list', method: 'GET', path: '/o', from: 'orders', where: { status: '?s' } }]);
    expect((await call('GET', '/o?s=paid')).body.data).toHaveLength(2);
    expect((await call('GET', '/o')).body.data).toHaveLength(4);
  });

  it("composite: one slot's param does not filter the other slots", async () => {
    const { call } = await setup(orders(), [
      { id: 'c', kind: 'composite', method: 'GET', path: '/c', shape: { all: { from: 'orders' }, some: { from: 'orders', where: { status: '?slot' } } } },
    ]);
    const { body } = await call('GET', '/c?slot=new');
    expect(body.all).toHaveLength(4);
    expect(body.some).toHaveLength(1);
  });

  it('one: the param is applied', async () => {
    const { call } = await setup(orders(), [{ id: 'o', kind: 'one', method: 'GET', path: '/o', from: 'orders', where: { id: '?id' } }]);
    expect((await call('GET', '/o?id=3')).body.id).toBe(3);
    expect((await call('GET', '/o?id=999')).status).toBe(404);
  });

  it('?mpug-bypass=1 is not a field filter', async () => {
    const { ctx, call } = await setup(orders(), [{ id: 'l', kind: 'list', method: 'GET', path: '/o', from: 'orders' }]);
    expect((await call('GET', '/o?mpug-bypass=1')).body.data).toHaveLength(4);
    expect((await listRecords('orders', new URLSearchParams('mpug-bypass=1'), ctx)).data).toHaveLength(4);
  });
});

describe('action effects', () => {
  const action = (effects: unknown[], respond: unknown = { status: 200, body: {} }): Route =>
    ({ id: 'a', kind: 'action', method: 'POST', path: '/a', effects, respond }) as Route;

  it.each([
    ['delete', { op: 'delete', table: 'orders', where: { userId: '$body.userId' } }],
    ['delete by ?param', { op: 'delete', table: 'orders', where: { userId: '?userId' } }],
    ['update', { op: 'update', table: 'orders', where: { userId: '$body.userId' }, set: { status: 'x' } }],
    ['increment', { op: 'increment', table: 'orders', where: { userId: '$body.userId' }, field: 'id' }],
  ])('%s with an unresolved binding touches nothing', async (_name, effect) => {
    const { ctx, call } = await setup(orders(), [action([effect])]);
    await call('POST', '/a', {});
    expect((await ctx.store.load('orders'))!.records).toEqual(orderRows.map((r, i) => ({ ...r, _seed: false, _index: i })));
  });

  it.each([
    ['one-of', { status: ['paid', 'refunded'] }, 1],
    ['$literal', { status: { $literal: 'paid' } }, 2],
  ])('`where` supports %s', async (_name, where, left) => {
    const { ctx, call } = await setup(orders(), [action([{ op: 'delete', table: 'orders', where }])]);
    await call('POST', '/a', {});
    expect(await count(ctx, 'orders')).toBe(left);
  });

  it('a relation resolves against a record inserted by an earlier effect', async () => {
    const { ctx, call } = await setup({ ...table('user', 0, { id: 'number.increment' }), ...table('post', 0, { id: 'number.increment', userId: 'data.user.id' }) }, [
      action([{ op: 'insert', table: 'user', name: 'u' }, { op: 'insert', table: 'post', set: { userId: '$ref.u.id' } }]),
    ]);
    expect((await call('POST', '/a', {})).status).toBe(200);
    expect((await ctx.store.load('post'))!.records[0]!.userId).toBe(1);
  });

  it('a value missing from the body keeps the generated / stored field', async () => {
    const { call } = await setup(orders(), [
      action([{ op: 'insert', table: 'orders', name: 'o', set: { status: '$body.status' } }], { ref: 'o' }),
      { ...action([{ op: 'update', table: 'orders', where: { id: 1 }, set: { status: '$body.status' }, name: 'o' }], { ref: 'o' }), id: 'b', path: '/b' } as Route,
    ]);
    expect(typeof (await call('POST', '/a', {})).body.status).toBe('string');
    expect((await call('POST', '/b', {})).body.status).toBe('paid');
  });

  it('respond is a read: an absent ?param drops its condition', async () => {
    const { call } = await setup(orders(), [action([], { from: 'orders', where: { status: '?s' } })]);
    expect((await call('POST', '/a', {})).body).toHaveLength(4);
    expect((await call('POST', '/a?s=new', {})).body).toHaveLength(1);
  });
});

describe('runtime simulation', () => {
  it.each<[string, Route]>([
    ['static', { id: 'x', kind: 'static', method: 'GET', path: '/x', status: 200, body: {} }],
    ['composite', { id: 'x', kind: 'composite', method: 'GET', path: '/x', shape: { a: { from: 'orders' } } }],
    ['action', { id: 'x', kind: 'action', method: 'POST', path: '/x', effects: [], respond: { status: 200, body: {} } }],
  ])('errorRate applies to %s routes', async (_kind, route) => {
    const { ctx, call } = await setup(orders(), [route]);
    ctx.runtime = { errorRate: 1, delay: 0 };
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const method = 'method' in route ? route.method : 'GET';
    expect((await call(method, '/x')).status).toBe(500);
    expect((await call(method, '/x?mpug-bypass=1')).status).toBe(200);
    spy.mockRestore();
  });
});

describe('list edge cases', () => {
  it('loads a relation target once per page, not once per record', async () => {
    const { ctx } = await setup({ ...table('user', 20, { id: 'number.increment', posts: 'data.post' }), ...table('post', 5, { id: 'uuid', userId: 'data.user.id' }) });
    const load = vi.spyOn(ctx.store, 'load');
    await listRecords('user', new URLSearchParams(), ctx);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('a non-latin ?groupBy without an envelope is a normal response', async () => {
    const { ctx, call } = await setup(orders(), [defaultResourceRoute('orders')]);
    ctx.pagination = { ...ctx.pagination, envelope: false };
    expect((await call('GET', `/orders?groupBy=${encodeURIComponent('имя')}&limitPerGroup=2`)).status).toBe(200);
  });

  it('fractional paging params are rounded down', async () => {
    const { ctx } = await setup(orders());
    const page = async (q: string) => listRecords('orders', new URLSearchParams(q), ctx);
    expect((await page('limit=2.7&page=1.9')).meta).toMatchObject({ limit: 2, page: 1 });
    expect((await page('limit=0.5')).data).toHaveLength(4); // same as an invalid limit: the default
  });
});
