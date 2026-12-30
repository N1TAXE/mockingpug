import { describe, expect, it, vi } from 'vitest';
import { parseEntitySchema } from '../../src/core/index.js';
import { MemoryStoreAdapter } from '../../src/store/memoryAdapter.js';
import { generateAll, type SchemaBundle } from '../../src/generator/index.js';
import { DEFAULT_CONFIG } from '../../src/cli/mockConfig.js';
import type { QueryContext } from '../../src/query/index.js';
import { executeGraphQL, generateGraphQLSDL } from '../../src/graphql/index.js';

const schemas: SchemaBundle = {
  user: {
    name: 'user',
    file: 'x',
    amount: 2,
    data: {
      id: { kind: 'number', mode: 'increment' },
      name: { kind: 'username', style: 'FS' },
      posts: { kind: 'crossRef', entity: 'post' }, // bare relation (read-time join)
    },
  },
  post: {
    name: 'post',
    file: 'x',
    amount: 3,
    data: {
      id: { kind: 'number', mode: 'increment' },
      title: { kind: 'lorem', length: 3 },
      userId: { kind: 'crossRef', entity: 'user', field: 'id' },
    },
  },
};

async function makeCtx(): Promise<QueryContext> {
  const store = new MemoryStoreAdapter();
  await generateAll(schemas, store, { seed: 'gql' });
  return { schemas, store, pagination: DEFAULT_CONFIG.pagination, seed: 'gql' };
}

describe('generateGraphQLSDL', () => {
  it('emits a type, list+byId query and CRUD mutations per entity', () => {
    const sdl = generateGraphQLSDL(schemas);
    expect(sdl).toContain('type User {');
    expect(sdl).toContain('posts: [Post!]'); // bare relation typed as a list
    expect(sdl).toContain('userId: Float'); // field-ref resolves to target field type
    expect(sdl).toContain('users(');
    expect(sdl).toContain('user(id: String!): User');
    expect(sdl).toContain('createUser(input: JSON): User');
    expect(sdl).toContain('deletePost(id: String!): Boolean');
  });
});

describe('executeGraphQL', () => {
  it('resolves a list query with a nested relation', async () => {
    const ctx = await makeCtx();
    const r = await executeGraphQL({ query: '{ users { id name posts { id } } }' }, ctx);
    expect(r.errors).toBeUndefined();
    const users = (r.data as { users: Array<{ id: number; posts: unknown[] }> }).users;
    expect(users).toHaveLength(2);
    expect(Array.isArray(users[0]!.posts)).toBe(true);
  });

  it('resolves a single record by id, and null when missing', async () => {
    const ctx = await makeCtx();
    const list = await executeGraphQL({ query: '{ users { id } }' }, ctx);
    const firstId = (list.data as { users: Array<{ id: number }> }).users[0]!.id;

    const hit = await executeGraphQL(
      { query: 'query($id:String!){ user(id:$id){ id name } }', variables: { id: String(firstId) } },
      ctx,
    );
    expect((hit.data as { user: { id: number } }).user.id).toBe(firstId);

    const miss = await executeGraphQL({ query: '{ user(id:"999999"){ id } }' }, ctx);
    expect((miss.data as { user: unknown }).user).toBeNull();
  });

  it('creates, updates and deletes through mutations, sharing the store with queries', async () => {
    const ctx = await makeCtx();

    const created = await executeGraphQL(
      { query: 'mutation($i:JSON){ createUser(input:$i){ id name } }', variables: { i: { name: 'Zoe' } } },
      ctx,
    );
    const newId = (created.data as { createUser: { id: number; name: string } }).createUser.id;
    expect((created.data as { createUser: { name: string } }).createUser.name).toBe('Zoe');

    const updated = await executeGraphQL(
      { query: 'mutation($id:String!,$i:JSON){ updateUser(id:$id,input:$i){ name } }', variables: { id: String(newId), i: { name: 'Zed' } } },
      ctx,
    );
    expect((updated.data as { updateUser: { name: string } }).updateUser.name).toBe('Zed');

    // The mutation wrote to the same store the query reads from.
    const after = await executeGraphQL({ query: '{ users { id } }' }, ctx);
    expect((after.data as { users: unknown[] }).users).toHaveLength(3);

    const del = await executeGraphQL(
      { query: 'mutation($id:String!){ deleteUser(id:$id) }', variables: { id: String(newId) } },
      ctx,
    );
    expect((del.data as { deleteUser: boolean }).deleteUser).toBe(true);

    const delMiss = await executeGraphQL(
      { query: 'mutation($id:String!){ deleteUser(id:$id) }', variables: { id: '999999' } },
      ctx,
    );
    expect((delMiss.data as { deleteUser: boolean }).deleteUser).toBe(false);
  });

  it('resolves relations below the first level, loading each table once', async () => {
    const deep: SchemaBundle = {
      ...schemas,
      post: { ...schemas.post!, data: { ...schemas.post!.data, comments: { kind: 'crossRef', entity: 'comment' } } },
      comment: { name: 'comment', file: 'x', amount: 20, data: { id: { kind: 'number', mode: 'increment' }, postId: { kind: 'crossRef', entity: 'post', field: 'id' } } },
    };
    const store = new MemoryStoreAdapter();
    await generateAll(deep, store, { seed: 'gql' });
    const ctx: QueryContext = { schemas: deep, store, pagination: DEFAULT_CONFIG.pagination, seed: 'gql' };
    const load = vi.spyOn(store, 'load');
    const r = await executeGraphQL({ query: '{ users { posts { id comments { postId } } } }' }, ctx);
    expect(r.errors).toBeUndefined();
    const posts = (r.data as any).users.flatMap((u: any) => u.posts) as { id: number; comments: { postId: number }[] }[];
    expect(posts.flatMap((p) => p.comments)).toHaveLength(20);
    for (const p of posts) for (const c of p.comments) expect(c.postId).toBe(p.id);
    expect(load.mock.calls.filter(([entity]) => entity === 'comment')).toHaveLength(1);
  });

  it('names the tables whose GraphQL names collide', async () => {
    const table = (name: string) => ({ name, file: 'x', amount: 1, data: { id: { kind: 'uuid' as const } } });
    const bundle = (...names: string[]) => Object.fromEntries(names.map((n) => [n, table(n)]));
    for (const names of [['user', 'users'], ['blog-post', 'blog_post'], ['query'], ['1st']]) {
      expect(() => generateGraphQLSDL(bundle(...names)), names.join()).toThrow(expect.objectContaining({ code: 'MP-GQL-001' }));
    }
    const ctx: QueryContext = { schemas: bundle('user', 'users'), store: new MemoryStoreAdapter(), pagination: DEFAULT_CONFIG.pagination, seed: 's' };
    const r = await executeGraphQL({ query: '{ users { id } }' }, ctx);
    expect(r.errors![0]!.message).toMatch(/table "users".*table "user"/s);
  });

  it('maps every field kind to a GraphQL type', () => {
    const dictionaries = { level: [{ value: 1 }], flag: [{ value: true }], role: [{ value: 'A' }] };
    const parsed = parseEntitySchema('item', 'x', {
      amount: 1,
      data: {
        n: 'enum[1,2]', s: 'enum[a,b]', mixed: 'enum[1,b]', tags: 'array[lorem].2', level: 'level', flag: 'flag', role: 'role',
        maybe: { when: { n: 1 }, then: 'number', else: 'number' }, either: { when: { n: 1 }, then: 'number', else: 'lorem' },
        obj: { a: 'uuid' }, on: 'boolean', slug: 'slugify[s,-]', 'not-gql': 'uuid', gone: 'data.nope', self: 'data.item.self',
      },
    }, Object.keys(dictionaries));
    const sdl = generateGraphQLSDL({ item: parsed }, dictionaries);
    const types = Object.fromEntries([...sdl.matchAll(/^  (\w+): (\S+)$/gm)].map((m) => [m[1], m[2]]));
    expect(types).toEqual({
      n: 'Float', s: 'String', mixed: 'String', tags: '[String]', level: 'Float', flag: 'Boolean', role: 'String', maybe: 'Float', either: 'JSON',
      obj: 'JSON', on: 'Boolean', slug: 'String', gone: 'JSON', self: 'JSON',
    });
    expect(sdl).not.toContain('Mutation'); // no id, nothing to address a record by
  });

  it('reports a GraphQL error for an unknown field instead of throwing', async () => {
    const ctx = await makeCtx();
    const r = await executeGraphQL({ query: '{ nope }' }, ctx);
    expect(r.errors?.[0]?.message).toMatch(/nope/);
  });
});
