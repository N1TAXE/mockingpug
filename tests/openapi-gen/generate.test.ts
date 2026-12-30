import { executeRoute } from '../../src/query/executeRoute.js';
import { MemoryStoreAdapter } from '../../src/store/memoryAdapter.js';
import { generateAll } from '../../src/generator/index.js';
import { matchRoute } from '../../src/core/routes.js';
import { describe, expect, it } from 'vitest';
import { generateOpenApiSpec } from '../../src/openapi-gen/generate.js';
import { DEFAULT_CONFIG } from '../../src/cli/mockConfig.js';
import type { EntitySchema } from '../../src/core/types.js';
import type { Route } from '../../src/core/routes.js';
import type { MockConfig } from '../../src/cli/mockConfig.js';

type Paths = Record<string, Record<string, unknown>>;
type Schemas = Record<string, Record<string, unknown>>;

function paths(spec: ReturnType<typeof generateOpenApiSpec>): Paths {
  return spec.paths as Paths;
}

function schemas(spec: ReturnType<typeof generateOpenApiSpec>): Schemas {
  return (spec.components as { schemas: Schemas }).schemas;
}

describe('generateOpenApiSpec : field type mapping', () => {
  it('maps every scalar generator kind to its JSON Schema type', () => {
    const entities: Record<string, EntitySchema> = {
      user: {
        name: 'user',
        file: 'x',
        amount: 1,
        data: {
          id: { kind: 'uuid' },
          age: { kind: 'number', mode: 'random', min: 0, max: 100 },
          login: { kind: 'username', style: 'FS' },
          email: { kind: 'email' },
          password: { kind: 'hash', algorithm: 'generic' },
          bio: { kind: 'lorem', length: 10 },
          createdAt: { kind: 'date' },
          isActive: { kind: 'boolean' },
          slug: { kind: 'slugify', field: 'login', separator: '-' },
        },
      },
    };
    const spec = generateOpenApiSpec(entities, undefined, DEFAULT_CONFIG);
    const user = schemas(spec).User as { properties: Record<string, Record<string, unknown>> };
    expect(user.properties.id).toEqual({ type: 'string', format: 'uuid' });
    expect(user.properties.age).toEqual({ type: 'number', minimum: 0, maximum: 100 });
    expect(user.properties.login).toEqual({ type: 'string' });
    expect(user.properties.email).toEqual({ type: 'string', format: 'email' });
    expect(user.properties.password).toEqual({ type: 'string' });
    expect(user.properties.bio).toEqual({ type: 'string', minLength: 10, maxLength: 10 });
    expect(user.properties.createdAt).toEqual({ type: 'string', format: 'date-time' });
    expect(user.properties.isActive).toEqual({ type: 'boolean' });
    expect(user.properties.slug).toEqual({ type: 'string' });
  });

  it('renders an inline enum as a string schema with an enum list', () => {
    const entities: Record<string, EntitySchema> = {
      user: { name: 'user', file: 'x', amount: 1, data: { role: { kind: 'enumInline', values: ['ADMIN', 'USER'] } } },
    };
    const spec = generateOpenApiSpec(entities, undefined, DEFAULT_CONFIG);
    const user = schemas(spec).User as { properties: Record<string, unknown> };
    expect(user.properties.role).toEqual({ type: 'string', enum: ['ADMIN', 'USER'] });
  });

  it('renders an array field with items recursing into the item type', () => {
    const entities: Record<string, EntitySchema> = {
      user: { name: 'user', file: 'x', amount: 1, data: { tags: { kind: 'array', item: { kind: 'lorem' }, count: 3 } } },
    };
    const spec = generateOpenApiSpec(entities, undefined, DEFAULT_CONFIG);
    const user = schemas(spec).User as { properties: Record<string, unknown> };
    expect(user.properties.tags).toEqual({ type: 'array', items: { type: 'string' }, minItems: 3, maxItems: 3 });
  });

  it('renders a nested object field as a nested object schema', () => {
    const entities: Record<string, EntitySchema> = {
      product: { name: 'product', file: 'x', amount: 1, data: { options: { kind: 'object', fields: { is_top: { kind: 'boolean' }, rank: { kind: 'number', mode: 'random' } } } } },
    };
    const spec = generateOpenApiSpec(entities, undefined, DEFAULT_CONFIG);
    const product = schemas(spec).Product as { properties: Record<string, unknown> };
    expect(product.properties.options).toEqual({ type: 'object', properties: { is_top: { type: 'boolean' }, rank: { type: 'number' } } });
  });

  it('renders an array of a field-level cross-reference with items recursing into the target field\'s schema', () => {
    const entities: Record<string, EntitySchema> = {
      order: {
        name: 'order',
        file: 'x',
        amount: 1,
        data: { relatedProductIds: { kind: 'array', item: { kind: 'crossRef', entity: 'product', field: 'id' }, count: 3 } },
      },
      product: { name: 'product', file: 'x', amount: 1, data: { id: { kind: 'number', mode: 'increment' } } },
    };
    const spec = generateOpenApiSpec(entities, undefined, DEFAULT_CONFIG);
    const order = schemas(spec).Order as { properties: Record<string, unknown> };
    expect(order.properties.relatedProductIds).toEqual({
      type: 'array',
      items: { type: 'number' },
      minItems: 3,
      maxItems: 3,
    });
  });

  it('renders a literal field as a const schema', () => {
    const entities: Record<string, EntitySchema> = {
      article: { name: 'article', file: 'x', amount: 1, data: { flag: { kind: 'literal', value: null } } },
    };
    const spec = generateOpenApiSpec(entities, undefined, DEFAULT_CONFIG);
    const article = schemas(spec).Article as { properties: Record<string, unknown> };
    expect(article.properties.flag).toEqual({ type: 'null' });
  });

  it('renders a non-null literal field with a const value', () => {
    const entities: Record<string, EntitySchema> = {
      article: { name: 'article', file: 'x', amount: 1, data: { flag: { kind: 'literal', value: true } } },
    };
    const spec = generateOpenApiSpec(entities, undefined, DEFAULT_CONFIG);
    const article = schemas(spec).Article as { properties: Record<string, unknown> };
    expect(article.properties.flag).toEqual({ type: 'boolean', const: true });
  });

  it('renders a conditional field as oneOf its two branch schemas', () => {
    const entities: Record<string, EntitySchema> = {
      article: {
        name: 'article',
        file: 'x',
        amount: 1,
        data: {
          publishedAt: {
            kind: 'conditional',
            when: { status: 'scheduled' },
            then: { kind: 'literal', value: null },
            else: { kind: 'date' },
          },
        },
      },
    };
    const spec = generateOpenApiSpec(entities, undefined, DEFAULT_CONFIG);
    const article = schemas(spec).Article as { properties: Record<string, unknown> };
    expect(article.properties.publishedAt).toEqual({
      oneOf: [{ type: 'null' }, { type: 'string', format: 'date-time' }],
    });
  });

  it('renders an all-primitive custom dictionary as a typed enum', () => {
    const entities: Record<string, EntitySchema> = {
      user: { name: 'user', file: 'x', amount: 1, data: { role: { kind: 'custom', name: 'role' } } },
    };
    const customDictionaries = { role: [{ value: 'ADMIN', max: 5 }, { value: 'USER', chance: 0.9 }] };
    const spec = generateOpenApiSpec(entities, undefined, DEFAULT_CONFIG, customDictionaries);
    const user = schemas(spec).User as { properties: Record<string, unknown> };
    expect(user.properties.role).toEqual({ type: 'string', enum: ['ADMIN', 'USER'] });
  });

  it('falls back to a bare string schema for a custom dictionary with non-primitive values', () => {
    const entities: Record<string, EntitySchema> = {
      user: { name: 'user', file: 'x', amount: 1, data: { config: { kind: 'custom', name: 'config' } } },
    };
    const customDictionaries = { config: [{ value: { nested: true } }] };
    const spec = generateOpenApiSpec(entities, undefined, DEFAULT_CONFIG, customDictionaries);
    const user = schemas(spec).User as { properties: Record<string, unknown> };
    expect(user.properties.config).toEqual({ type: 'string' });
  });

  it('renders a bare cross-entity relation as an array of $ref to the target entity', () => {
    const entities: Record<string, EntitySchema> = {
      user: { name: 'user', file: 'x', amount: 1, data: { posts: { kind: 'crossRef', entity: 'blogpost' } } },
      blogpost: { name: 'blogpost', file: 'x', amount: 1, data: { id: { kind: 'uuid' } } },
    };
    const spec = generateOpenApiSpec(entities, undefined, DEFAULT_CONFIG);
    const user = schemas(spec).User as { properties: Record<string, unknown> };
    expect(user.properties.posts).toEqual({ type: 'array', items: { $ref: '#/components/schemas/Blogpost' } });
  });

  it('renders a field-level cross-entity relation as the target field\'s own schema', () => {
    const entities: Record<string, EntitySchema> = {
      blogpost: { name: 'blogpost', file: 'x', amount: 1, data: { author: { kind: 'crossRef', entity: 'user', field: 'id' } } },
      user: { name: 'user', file: 'x', amount: 1, data: { id: { kind: 'number', mode: 'increment' } } },
    };
    const spec = generateOpenApiSpec(entities, undefined, DEFAULT_CONFIG);
    const blogpost = schemas(spec).Blogpost as { properties: Record<string, unknown> };
    expect(blogpost.properties.author).toEqual({ type: 'number' });
  });

  it('falls back gracefully when a cross-reference points at an unknown entity', () => {
    const entities: Record<string, EntitySchema> = {
      user: { name: 'user', file: 'x', amount: 1, data: { posts: { kind: 'crossRef', entity: 'ghost' } } },
    };
    const spec = generateOpenApiSpec(entities, undefined, DEFAULT_CONFIG);
    const user = schemas(spec).User as { properties: Record<string, unknown> };
    expect(user.properties.posts).toEqual({ type: 'array', items: {} });
  });

  it('expands a multi-pick cross-reference into one property per projected field, not the schema key, including a filter param each', () => {
    const entities: Record<string, EntitySchema> = {
      order: {
        name: 'order',
        file: 'x',
        amount: 1,
        data: { product: { kind: 'crossRef', entity: 'product', fields: ['id', 'name'] } },
      },
      product: {
        name: 'product',
        file: 'x',
        amount: 1,
        data: { id: { kind: 'number', mode: 'increment' }, name: { kind: 'lorem' } },
      },
    };
    const spec = generateOpenApiSpec(entities, undefined, DEFAULT_CONFIG);
    const order = schemas(spec).Order as { properties: Record<string, unknown> };
    expect(order.properties.id).toEqual({ type: 'number' });
    expect(order.properties.name).toEqual({ type: 'string' });
    expect(order.properties.product).toBeUndefined();

    const listParams = (paths(spec)['/order'] as { get: { parameters: Array<{ name: string }> } }).get.parameters;
    expect(listParams.some((p) => p.name === 'id')).toBe(true);
    expect(listParams.some((p) => p.name === 'name')).toBe(true);
    expect(listParams.some((p) => p.name === 'product')).toBe(false);
  });

  it('does not hang on a field-level cross-reference cycle', () => {
    const entities: Record<string, EntitySchema> = {
      a: { name: 'a', file: 'x', amount: 1, data: { bRef: { kind: 'crossRef', entity: 'b', field: 'aRef' } } },
      b: { name: 'b', file: 'x', amount: 1, data: { aRef: { kind: 'crossRef', entity: 'a', field: 'bRef' } } },
    };
    expect(() => generateOpenApiSpec(entities, undefined, DEFAULT_CONFIG)).not.toThrow();
  });

  it('PascalCases hyphenated/underscored entity names for the schema component name', () => {
    const entities: Record<string, EntitySchema> = {
      'blog-post': { name: 'blog-post', file: 'x', amount: 1, data: { id: { kind: 'uuid' } } },
    };
    const spec = generateOpenApiSpec(entities, undefined, DEFAULT_CONFIG);
    expect(schemas(spec)).toHaveProperty('BlogPost');
  });
});

describe('generateOpenApiSpec : REST surface', () => {
  const entities: Record<string, EntitySchema> = {
    user: { name: 'user', file: 'x', amount: 1, data: { id: { kind: 'number', mode: 'increment' }, name: { kind: 'username', style: 'FS' } } },
  };

  it('exposes GET/POST on the collection and GET/PUT/PATCH/DELETE on one record', () => {
    const spec = generateOpenApiSpec(entities, undefined, DEFAULT_CONFIG);
    const p = paths(spec);
    expect(Object.keys(p['/user']!)).toEqual(['get', 'post']);
    expect(Object.keys(p['/user/{id}']!).sort()).toEqual(['delete', 'get', 'parameters', 'patch', 'put']);
  });

  it('never emits a devtools sub-API path', () => {
    const spec = generateOpenApiSpec(entities, undefined, DEFAULT_CONFIG);
    expect(Object.keys(paths(spec)).some((p) => p.includes('__mockingpug'))).toBe(false);
  });

  it('includes one optional query parameter per schema field for filtering, plus sort/q/searchFields', () => {
    const spec = generateOpenApiSpec(entities, undefined, DEFAULT_CONFIG);
    const listGet = paths(spec)['/user']!.get as { parameters: Array<{ name: string }> };
    const names = listGet.parameters.map((p) => p.name);
    expect(names).toEqual(expect.arrayContaining(['id', 'name', 'sort', 'q', 'searchFields']));
  });

  it('list response is { data, meta } when pagination.envelope is true (the default)', () => {
    const spec = generateOpenApiSpec(entities, undefined, DEFAULT_CONFIG);
    const listGet = paths(spec)['/user']!.get as { responses: { 200: { content: { 'application/json': { schema: unknown } } } } };
    const body = listGet.responses['200'].content['application/json'].schema as Record<string, unknown>;
    expect(body).toMatchObject({ type: 'object', properties: { data: { type: 'array' }, meta: { $ref: '#/components/schemas/PageMeta' } } });
    expect(schemas(spec)).toHaveProperty('PageMeta');
  });

  it('reflects response.meta by inlining the reshaped meta object (no PageMeta component)', () => {
    const config: MockConfig = { ...DEFAULT_CONFIG, response: { meta: { per_page: '$limit', total_pages: '$pageCount', locale: 'en' } } };
    const spec = generateOpenApiSpec(entities, undefined, config);
    const body = (paths(spec)['/user']!.get as any).responses['200'].content['application/json'].schema;
    expect(body.properties.meta).toEqual({
      type: 'object',
      properties: { per_page: { type: 'integer' }, total_pages: { type: 'integer' }, locale: { const: 'en' } },
    });
    expect(schemas(spec)).not.toHaveProperty('PageMeta');
  });

  it('reflects a response.envelope template ($payload/$meta/listKey + literals)', () => {
    const config: MockConfig = { ...DEFAULT_CONFIG, response: { envelope: { rows: '$payload', page_info: '$meta', errors: [] }, listKey: 'items' } };
    const routes = [{ id: 'u', kind: 'list', method: 'GET', path: '/users', from: 'user' }, { id: 'r', kind: 'resource', table: 'user', path: '/user', methods: ['list'] }] as any;
    const spec = generateOpenApiSpec(entities, routes, config);
    // Legacy `resource` CRUD isn't enveloped (see executeRoute.test.ts).
    expect(Object.keys((paths(spec)['/user']!.get as any).responses['200'].content['application/json'].schema.properties)).toEqual(['data', 'meta']);
    const body = (paths(spec)['/users']!.get as any).responses['200'].content['application/json'].schema;
    expect(body.properties.rows).toEqual({ type: 'object', properties: { items: { type: 'array', items: expect.objectContaining({ type: 'object' }) } } });
    expect(body.properties.page_info).toEqual({ $ref: '#/components/schemas/PageMeta' });
    expect(body.properties.errors).toEqual({ const: [] });
    expect(schemas(spec)).toHaveProperty('PageMeta');
  });

  it('documents what executeRoute really returns: envelopes on every kind, paginate: false as a bare array', async () => {
    const routes = [
      { id: 'one', kind: 'one', method: 'GET', path: '/users/:id', from: 'user', where: { id: ':id' }, select: ['id'] },
      { id: 'all', kind: 'list', method: 'GET', path: '/all', from: 'user', select: ['id'], paginate: false },
      { id: 'map', kind: 'mutation', method: 'POST', path: '/users', response: '{"ok":true}' },
      { id: 'mix', kind: 'composite', method: 'GET', path: '/mix', shape: { me: { from: 'user', first: true, select: ['id'] } } },
    ] as Route[];
    const schemaOf = (spec: any, path: string, method = 'get') => paths(spec)[path]![method] as any;
    const plain = generateOpenApiSpec(entities, routes, DEFAULT_CONFIG);
    const all = schemaOf(plain, '/all');
    expect(all.responses['200'].content['application/json'].schema.type).toBe('array');
    expect((all.parameters as { name: string }[]).map((p) => p.name)).not.toContain('page');

    const response = { envelope: { result: '$payload', info: '$meta' } };
    const spec = generateOpenApiSpec(entities, routes, { ...DEFAULT_CONFIG, response });
    const store = new MemoryStoreAdapter();
    await generateAll(entities as any, store, { seed: 's', customDictionaries: { role: [{ value: 'A' }] } });
    const ctx = { schemas: entities, store, pagination: DEFAULT_CONFIG.pagination, seed: 's', response } as any;
    for (const [method, path, url] of [['get', '/users/{id}', '/users/1'], ['get', '/all', '/all'], ['post', '/users', '/users'], ['get', '/mix', '/mix']] as const) {
      const match = matchRoute(method.toUpperCase(), `/api${url}`, routes)!;
      const id = ((await store.load('user'))!.records[0] as any).id;
      if (match.params.id) match.params.id = String(id);
      const body = await (await executeRoute(match, new Request(`http://x/api${url}`, { method: method.toUpperCase() }), ctx)).json();
      const documented = schemaOf(spec, path, method).responses['200'].content['application/json'].schema;
      expect(Object.keys(documented.properties), path).toEqual(Object.keys(body));
      expect(body.info).toBeNull();
      expect(documented.properties.info).toEqual({ type: 'null' });
    }
  });

  it('a table named "error" keeps its own component next to the shared error one', () => {
    const table = { error: { name: 'error', file: 'x', amount: 1, data: { id: { kind: 'uuid' } } } } as any;
    const spec = generateOpenApiSpec(table, undefined, DEFAULT_CONFIG);
    expect((schemas(spec).Error as any).properties).toHaveProperty('error');
    expect((schemas(spec).ErrorRecord as any).properties).toHaveProperty('id');
    expect(JSON.stringify(paths(spec)['/error/{id}'])).toContain('#/components/schemas/ErrorRecord');
  });

  it('reflects a per-route responseShape.meta on a list operation', () => {
    const routes = [{ id: 'u', kind: 'list', method: 'GET', path: '/users', from: 'user', responseShape: { meta: { per_page: '$limit' } } }] as any;
    const spec = generateOpenApiSpec(entities, routes, DEFAULT_CONFIG);
    const body = (paths(spec)['/users']!.get as any).responses['200'].content['application/json'].schema;
    expect(body.properties.meta).toEqual({ type: 'object', properties: { per_page: { type: 'integer' } } });
    // The only route inlines its meta, so the default PageMeta component is unreferenced and not registered.
    expect(schemas(spec)).not.toHaveProperty('PageMeta');
  });

  it('list response is a raw array + documented headers when pagination.envelope is false', () => {
    const config: MockConfig = { ...DEFAULT_CONFIG, pagination: { ...DEFAULT_CONFIG.pagination, envelope: false } };
    const spec = generateOpenApiSpec(entities, undefined, config);
    const listGet = paths(spec)['/user']!.get as {
      responses: { 200: { content: { 'application/json': { schema: unknown } }; headers: Record<string, unknown> } };
    };
    const body = listGet.responses['200'].content['application/json'].schema as Record<string, unknown>;
    expect(body).toEqual({ type: 'array', items: { $ref: '#/components/schemas/User' } });
    expect(Object.keys(listGet.responses['200'].headers)).toEqual(expect.arrayContaining(['X-Total-Count', 'X-Limit', 'X-Page']));
    expect(schemas(spec)).not.toHaveProperty('PageMeta');
  });

  it('list response has no pagination params/meta at all when pagination.strategy is false', () => {
    const config: MockConfig = { ...DEFAULT_CONFIG, pagination: { ...DEFAULT_CONFIG.pagination, strategy: false } };
    const spec = generateOpenApiSpec(entities, undefined, config);
    const listGet = paths(spec)['/user']!.get as { parameters: Array<{ name: string }>; responses: { 200: { headers?: unknown } } };
    expect(listGet.parameters.some((p) => p.name === 'page' || p.name === 'limit')).toBe(false);
    expect(listGet.responses['200'].headers).toBeUndefined();
  });

  it('uses offset/limit params and OffsetMeta for the offset strategy', () => {
    const config: MockConfig = { ...DEFAULT_CONFIG, pagination: { ...DEFAULT_CONFIG.pagination, strategy: 'offset' } };
    const spec = generateOpenApiSpec(entities, undefined, config);
    const listGet = paths(spec)['/user']!.get as { parameters: Array<{ name: string }> };
    expect(listGet.parameters.map((p) => p.name)).toEqual(expect.arrayContaining(['offset', 'limit']));
    expect(schemas(spec)).toHaveProperty('OffsetMeta');
  });

  it('uses a cursor param and CursorMeta for the cursor strategy', () => {
    const config: MockConfig = { ...DEFAULT_CONFIG, pagination: { ...DEFAULT_CONFIG.pagination, strategy: 'cursor' } };
    const spec = generateOpenApiSpec(entities, undefined, config);
    const listGet = paths(spec)['/user']!.get as { parameters: Array<{ name: string }> };
    expect(listGet.parameters.map((p) => p.name)).toEqual(expect.arrayContaining(['cursor', 'limit']));
    expect(schemas(spec)).toHaveProperty('CursorMeta');
  });

  it('respects custom pagination param names', () => {
    const config: MockConfig = {
      ...DEFAULT_CONFIG,
      pagination: { ...DEFAULT_CONFIG.pagination, params: { ...DEFAULT_CONFIG.pagination.params, page: 'p', limit: 'perPage' } },
    };
    const spec = generateOpenApiSpec(entities, undefined, config);
    const listGet = paths(spec)['/user']!.get as { parameters: Array<{ name: string }> };
    expect(listGet.parameters.map((p) => p.name)).toEqual(expect.arrayContaining(['p', 'perPage']));
  });

  it('uses the configured baseUrl as the server URL', () => {
    const config: MockConfig = { ...DEFAULT_CONFIG, baseUrl: '/backend' };
    const spec = generateOpenApiSpec(entities, undefined, config);
    expect((spec.servers as Array<{ url: string }>)[0]!.url).toBe('/backend');
  });

  it('DELETE has no request body and responds 204', () => {
    const spec = generateOpenApiSpec(entities, undefined, DEFAULT_CONFIG);
    const del = paths(spec)['/user/{id}']!.delete as { requestBody?: unknown; responses: Record<string, { description: string }> };
    expect(del.requestBody).toBeUndefined();
    expect(del.responses['204']!.description).toBe('No Content');
  });

  it('public generateOpenApi (R19) works from the root export with config optional', async () => {
    const { generateOpenApi, renderOpenApiHtml } = await import('../../src/core/index.js');
    const entities: Record<string, EntitySchema> = {
      order: { name: 'order', file: 'x', amount: 1, data: { id: { kind: 'number', mode: 'increment' } } },
    };
    const routes: Route[] = [{ id: 'orders_list', kind: 'list', method: 'GET', path: '/orders', from: 'order' }];
    // no config passed → defaults (page pagination, /api base)
    const spec = generateOpenApi(entities, routes) as ReturnType<typeof generateOpenApiSpec>;
    expect(spec.openapi).toBe('3.1.0');
    expect(Object.keys(paths(spec))).toEqual(['/orders']);
    expect((spec.servers as Array<{ url: string }>)[0]!.url).toBe('/api');
    expect(typeof renderOpenApiHtml(spec)).toBe('string');
  });

  it('every entity gets its own tag, sorted alphabetically', () => {
    const multi: Record<string, EntitySchema> = {
      zebra: { name: 'zebra', file: 'x', amount: 1, data: { id: { kind: 'uuid' } } },
      alpha: { name: 'alpha', file: 'x', amount: 1, data: { id: { kind: 'uuid' } } },
    };
    const spec = generateOpenApiSpec(multi, undefined, DEFAULT_CONFIG);
    expect((spec.tags as Array<{ name: string }>).map((t) => t.name)).toEqual(['alpha', 'zebra']);
  });
});

describe('generateOpenApiSpec : route-driven endpoints (R5)', () => {
  const entities: Record<string, EntitySchema> = {
    order: { name: 'order', file: 'x', amount: 1, data: { id: { kind: 'number', mode: 'increment' }, userId: { kind: 'crossRef', entity: 'user', field: 'id' }, total: { kind: 'number', mode: 'random', min: 0, max: 9 }, secret: { kind: 'hash', algorithm: 'generic' } } },
    user: { name: 'user', file: 'x', amount: 1, data: { id: { kind: 'number', mode: 'increment' }, name: { kind: 'username', style: 'FS' } } },
    transaction: { name: 'transaction', file: 'x', amount: 1, data: { id: { kind: 'uuid' }, orderId: { kind: 'crossRef', entity: 'order', field: 'id' } } },
  };

  it('list/one project select + include, and mark unreturned fields writeOnly', () => {
    const routes: Route[] = [
      { id: 'orders_list', kind: 'list', method: 'GET', path: '/orders', from: 'order', select: ['id', 'total'] },
      { id: 'order_full', kind: 'one', method: 'GET', path: '/orders/:id/full', from: 'order', where: { id: ':id' }, select: ['id'], include: { user: 'userId', transactions: { from: 'transaction', by: 'orderId' } } },
    ];
    const spec = generateOpenApiSpec(entities, routes, DEFAULT_CONFIG);
    const p = paths(spec);

    // list response items = only selected fields, wrapped in the envelope
    const items = ((p['/orders']!.get as any).responses['200'].content['application/json'].schema.properties.data.items) as { properties: Record<string, unknown> };
    expect(Object.keys(items.properties).sort()).toEqual(['id', 'total']);

    // one response = select ['id'] + include keys (FK → $ref object, reverse → array)
    const one = ((p['/orders/{id}/full']!.get as any).responses['200'].content['application/json'].schema.properties) as Record<string, any>;
    expect(Object.keys(one).sort()).toEqual(['id', 'transactions', 'user']);
    expect(one.user).toEqual({ $ref: '#/components/schemas/User' });
    expect(one.transactions).toEqual({ type: 'array', items: { $ref: '#/components/schemas/Transaction' } });

    // "secret"/"userId"/"name(total)" never returned by any order endpoint → writeOnly on the component
    const order = schemas(spec).Order as { properties: Record<string, any> };
    expect(order.properties.secret.writeOnly).toBe(true);
    expect(order.properties.id.writeOnly).toBeUndefined(); // id IS returned (in select)
  });

  it('mutation documents request/response examples and does not appear as a write on the store', () => {
    const routes: Route[] = [
      { id: 'order_pay', kind: 'mutation', method: 'POST', path: '/orders/:id/pay', body: '{"method":"card"}', response: '{"status":"paid"}' },
    ];
    const spec = generateOpenApiSpec(entities, routes, DEFAULT_CONFIG);
    const op = paths(spec)['/orders/{id}/pay']!.post as any;
    expect(op.requestBody.content['application/json'].example).toEqual({ method: 'card' });
    expect(op.responses['200'].content['application/json'].example).toEqual({ status: 'paid' });
  });

  it('a table with no route is internal (no path) but still emitted as a component for includes', () => {
    const routes: Route[] = [{ id: 'orders_list', kind: 'list', method: 'GET', path: '/orders', from: 'order' }];
    const spec = generateOpenApiSpec(entities, routes, DEFAULT_CONFIG);
    expect(Object.keys(paths(spec))).toEqual(['/orders']); // only the declared endpoint
    expect(schemas(spec).Transaction).toBeDefined(); // component still available
    expect((spec.tags as Array<{ name: string }>).map((t) => t.name)).toEqual(['order']); // only routed table tagged
  });
});
