import { afterEach, describe, expect, it, vi } from 'vitest';
import { createNextHandlers, type NextRouteContext } from '../../src/next/handler.js';
import { generateAll, type SchemaBundle } from '../../src/generator/index.js';
import { MemoryStoreAdapter } from '../../src/store/index.js';
import type { FieldSpec } from '../../src/core/index.js';
import { DEFAULT_CONFIG } from '../../src/cli/mockConfig.js';
import type { QueryContext } from '../../src/query/index.js';

const increment: FieldSpec = { kind: 'number', mode: 'increment' };

function userSchemas(amount: number): SchemaBundle {
  return {
    user: {
      name: 'user',
      file: 'mock/api/user/schema.json',
      amount,
      data: { id: increment, name: { kind: 'username', style: 'FS' } },
    },
  };
}

async function makeContext(amount: number): Promise<QueryContext> {
  const schemas = userSchemas(amount);
  const store = new MemoryStoreAdapter();
  await generateAll(schemas, store, { seed: 'devtools-test' });
  return {
    schemas,
    store,
    pagination: DEFAULT_CONFIG.pagination,
    seed: 'devtools-test',
    runtime: { errorRate: 0, delay: 0 },
  };
}

function plainParams(mock: string[]): NextRouteContext {
  return { params: { mock } };
}

describe('devtools sub-API (`{baseUrl}/__mockingpug/*`)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rejects writes from another origin, but not from the panel, a proxy or curl', async () => {
    const ctx = await makeContext(5);
    const handlers = createNextHandlers(ctx);
    const send = async (headers: Record<string, string>) =>
      (
        await handlers.POST(
          new Request('http://localhost:3000/api/__mockingpug/snapshot', { method: 'POST', headers, body: '{}' }),
          plainParams(['__mockingpug', 'snapshot']),
        )
      ).status;

    expect(await send({ origin: 'https://evil.example' })).toBe(403);
    expect(await send({ origin: 'null' })).toBe(403);
    expect(await send({ origin: 'http://localhost:3000' })).toBe(200);
    expect(await send({ origin: 'https://my.tunnel.dev', 'x-forwarded-host': 'my.tunnel.dev' })).toBe(200);
    expect(await send({})).toBe(200);
  });

  it('GET __mockingpug lists entity counts, the current runtime config, and docsEnabled (default true)', async () => {
    const ctx = await makeContext(5);
    const handlers = createNextHandlers(ctx);
    const res = await handlers.GET(new Request('http://localhost/api/__mockingpug'), plainParams(['__mockingpug']));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      entities: Record<string, number>;
      runtime: { delay: number; errorRate: number };
      docsEnabled: boolean;
    };
    expect(body.entities).toEqual({ user: 5 });
    expect(body.runtime).toEqual({ delay: 0, errorRate: 0 });
    expect(body.docsEnabled).toBe(true);
  });

  it('GET __mockingpug/records/:entity returns up to 10 records', async () => {
    const ctx = await makeContext(25);
    const handlers = createNextHandlers(ctx);
    const res = await handlers.GET(
      new Request('http://localhost/api/__mockingpug/records/user'),
      plainParams(['__mockingpug', 'records', 'user']),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { records: unknown[] };
    expect(body.records).toHaveLength(10);
  });

  it('POST __mockingpug/runtime mutates ctx.runtime in place, visible to later requests', async () => {
    const ctx = await makeContext(1);
    const handlers = createNextHandlers(ctx);

    const res = await handlers.POST(
      new Request('http://localhost/api/__mockingpug/runtime', {
        method: 'POST',
        body: JSON.stringify({ delay: 5, errorRate: 1 }),
      }),
      plainParams(['__mockingpug', 'runtime']),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ delay: 5, errorRate: 1 });
    expect(ctx.runtime).toEqual({ delay: 5, errorRate: 1 });

    const failing = await handlers.GET(new Request('http://localhost/api/user'), plainParams(['user']));
    expect(failing.status).toBe(500);
  });

  it('PUT __mockingpug/records/:entity/:id updates a record, bypassing runtime.errorRate/delay', async () => {
    const ctx = await makeContext(3);
    ctx.runtime = { errorRate: 1, delay: 0 };
    const handlers = createNextHandlers(ctx);
    const stored = await ctx.store.load('user');
    const id = String(stored!.records[0]!.id);

    const res = await handlers.PUT(
      new Request(`http://localhost/api/__mockingpug/records/user/${id}`, {
        method: 'PUT',
        body: JSON.stringify({ name: 'Edited By Devtools' }),
      }),
      plainParams(['__mockingpug', 'records', 'user', id]),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { record: { name: string } };
    expect(body.record.name).toBe('Edited By Devtools');

    const after = await ctx.store.load('user');
    expect(after!.records.find((r) => String(r.id) === id)?.name).toBe('Edited By Devtools');
  });

  it('PUT __mockingpug/records/:entity/:id returns a clean 404 for an unknown id', async () => {
    const ctx = await makeContext(1);
    const handlers = createNextHandlers(ctx);
    const res = await handlers.PUT(
      new Request('http://localhost/api/__mockingpug/records/user/999', {
        method: 'PUT',
        body: JSON.stringify({ name: 'X' }),
      }),
      plainParams(['__mockingpug', 'records', 'user', '999']),
    );
    expect(res.status).toBe(404);
  });

  it('PUT to a real entity path (no devtools segment) is unaffected by the devtools route', async () => {
    const ctx = await makeContext(2);
    const handlers = createNextHandlers(ctx);
    const res = await handlers.PUT(
      new Request('http://localhost/api/user/1', { method: 'PUT', body: JSON.stringify({ name: 'Real Update' }) }),
      plainParams(['user', '1']),
    );
    expect(res.status).toBe(200);
    expect((await res.json()) as { name: string }).toMatchObject({ name: 'Real Update' });
  });

  it('POST __mockingpug/reset/:entity wipes and regenerates one entity', async () => {
    const ctx = await makeContext(3);
    const handlers = createNextHandlers(ctx);

    await handlers.PUT(
      new Request('http://localhost/api/user/1', { method: 'PUT', body: JSON.stringify({ name: 'Mutated' }) }),
      plainParams(['user', '1']),
    );

    const res = await handlers.POST(
      new Request('http://localhost/api/__mockingpug/reset/user', { method: 'POST' }),
      plainParams(['__mockingpug', 'reset', 'user']),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { records: Array<{ name: string }> };
    expect(body.records).toHaveLength(3);
    expect(body.records.find((r) => r.name === 'Mutated')).toBeUndefined();
  });

  it('an unknown devtools sub-route returns 404', async () => {
    const ctx = await makeContext(1);
    const handlers = createNextHandlers(ctx);
    const res = await handlers.GET(
      new Request('http://localhost/api/__mockingpug/nope'),
      plainParams(['__mockingpug', 'nope']),
    );
    expect(res.status).toBe(404);
  });

  it('GET __mockingpug/requests lists the recorded request log, most-recent-first', async () => {
    const { RequestLog } = await import('../../src/query/index.js');
    const ctx = await makeContext(1);
    ctx.requestLog = new RequestLog();
    const handlers = createNextHandlers(ctx);

    await handlers.GET(new Request('http://localhost/api/user'), plainParams(['user']));
    await handlers.GET(new Request('http://localhost/api/user/999'), plainParams(['user', '999']));

    const res = await handlers.GET(
      new Request('http://localhost/api/__mockingpug/requests'),
      plainParams(['__mockingpug', 'requests']),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { requests: Array<{ method: string; path: string; status: number }> };
    expect(body.requests).toHaveLength(2);
    expect(body.requests[0]).toMatchObject({ method: 'GET', path: '/api/user/999', status: 404 });
  });

  it('GET __mockingpug/requests returns an empty array when ctx.requestLog is unset', async () => {
    const ctx = await makeContext(1);
    const handlers = createNextHandlers(ctx);
    const res = await handlers.GET(
      new Request('http://localhost/api/__mockingpug/requests'),
      plainParams(['__mockingpug', 'requests']),
    );
    expect(res.status).toBe(200);
    expect((await res.json()) as { requests: unknown[] }).toEqual({ requests: [] });
  });

  it('POST __mockingpug/requests/clear empties the request log', async () => {
    const { RequestLog } = await import('../../src/query/index.js');
    const ctx = await makeContext(1);
    ctx.requestLog = new RequestLog();
    const handlers = createNextHandlers(ctx);

    await handlers.GET(new Request('http://localhost/api/user'), plainParams(['user']));
    expect(ctx.requestLog.list()).toHaveLength(1);

    const res = await handlers.POST(
      new Request('http://localhost/api/__mockingpug/requests/clear', { method: 'POST' }),
      plainParams(['__mockingpug', 'requests', 'clear']),
    );
    expect(res.status).toBe(200);
    expect(ctx.requestLog.list()).toHaveLength(0);
  });

  it('GET __mockingpug/override/:entity returns {} when nothing is armed', async () => {
    const ctx = await makeContext(1);
    const handlers = createNextHandlers(ctx);
    const res = await handlers.GET(
      new Request('http://localhost/api/__mockingpug/override/user'),
      plainParams(['__mockingpug', 'override', 'user']),
    );
    expect(res.status).toBe(200);
    expect((await res.json()) as { override: unknown }).toEqual({ override: {} });
  });

  it('POST __mockingpug/override/:entity arms the override, visible to a later GET peek and to real requests', async () => {
    const { OneShotOverrides } = await import('../../src/query/index.js');
    const ctx = await makeContext(1);
    ctx.oneShotOverrides = new OneShotOverrides();
    const handlers = createNextHandlers(ctx);

    const postRes = await handlers.POST(
      new Request('http://localhost/api/__mockingpug/override/user', {
        method: 'POST',
        body: JSON.stringify({ failNext: true }),
      }),
      plainParams(['__mockingpug', 'override', 'user']),
    );
    expect(postRes.status).toBe(200);
    expect((await postRes.json()) as { override: unknown }).toEqual({ override: { failNext: true } });

    const peekRes = await handlers.GET(
      new Request('http://localhost/api/__mockingpug/override/user'),
      plainParams(['__mockingpug', 'override', 'user']),
    );
    expect((await peekRes.json()) as { override: unknown }).toEqual({ override: { failNext: true } });

    const userRes = await handlers.GET(new Request('http://localhost/api/user'), plainParams(['user']));
    expect(userRes.status).toBe(500);
  });

  it('GET __mockingpug reports requestBypassAvailable: false when no "target" is configured', async () => {
    const ctx = await makeContext(1);
    const handlers = createNextHandlers(ctx);
    const res = await handlers.GET(new Request('http://localhost/api/__mockingpug'), plainParams(['__mockingpug']));
    const body = (await res.json()) as { requestBypassAvailable: boolean };
    expect(body.requestBypassAvailable).toBe(false);
  });

  it('GET __mockingpug reports requestBypassAvailable: true once "target" is configured', async () => {
    const ctx = await makeContext(1);
    ctx.target = 'https://real.example.com';
    const handlers = createNextHandlers(ctx);
    const res = await handlers.GET(new Request('http://localhost/api/__mockingpug'), plainParams(['__mockingpug']));
    const body = (await res.json()) as { requestBypassAvailable: boolean };
    expect(body.requestBypassAvailable).toBe(true);
  });

  it('GET __mockingpug/requestBypass returns [] when nothing is bypassed', async () => {
    const ctx = await makeContext(1);
    const handlers = createNextHandlers(ctx);
    const res = await handlers.GET(
      new Request('http://localhost/api/__mockingpug/requestBypass'),
      plainParams(['__mockingpug', 'requestBypass']),
    );
    expect(res.status).toBe(200);
    expect((await res.json()) as { keys: string[] }).toEqual({ keys: [] });
  });

  it('POST __mockingpug/requestBypass arms bypass, visible to a later GET list and to real requests', async () => {
    const { RequestBypass } = await import('../../src/query/index.js');
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ real: true }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const ctx = await makeContext(1);
    ctx.requestBypass = new RequestBypass();
    ctx.target = 'https://real.example.com';
    const handlers = createNextHandlers(ctx);

    const postRes = await handlers.POST(
      new Request('http://localhost/api/__mockingpug/requestBypass', {
        method: 'POST',
        body: JSON.stringify({ method: 'GET', pathname: '/api/user/1', bypassed: true }),
      }),
      plainParams(['__mockingpug', 'requestBypass']),
    );
    expect(postRes.status).toBe(200);
    expect((await postRes.json()) as { bypassed: boolean }).toEqual({ bypassed: true });

    const listRes = await handlers.GET(
      new Request('http://localhost/api/__mockingpug/requestBypass'),
      plainParams(['__mockingpug', 'requestBypass']),
    );
    expect((await listRes.json()) as { keys: string[] }).toEqual({ keys: ['GET /api/user/1'] });

    const realRes = await handlers.GET(new Request('http://localhost/api/user/1'), plainParams(['user', '1']));
    expect(await realRes.json()).toEqual({ real: true });
  });

  it('POST __mockingpug/requestBypass with bypassed: false un-bypasses the request', async () => {
    const { RequestBypass } = await import('../../src/query/index.js');
    const ctx = await makeContext(1);
    ctx.requestBypass = new RequestBypass();
    ctx.requestBypass.set('GET', '/api/user/1', true);
    const handlers = createNextHandlers(ctx);

    const res = await handlers.POST(
      new Request('http://localhost/api/__mockingpug/requestBypass', {
        method: 'POST',
        body: JSON.stringify({ method: 'GET', pathname: '/api/user/1', bypassed: false }),
      }),
      plainParams(['__mockingpug', 'requestBypass']),
    );
    expect((await res.json()) as { bypassed: boolean }).toEqual({ bypassed: false });
    expect(ctx.requestBypass.isBypassed('GET', '/api/user/1')).toBe(false);
  });

  it('devtools requestBypass calls are never written to ctx.requestLog', async () => {
    const { RequestBypass, RequestLog } = await import('../../src/query/index.js');
    const ctx = await makeContext(1);
    ctx.requestLog = new RequestLog();
    ctx.requestBypass = new RequestBypass();
    const handlers = createNextHandlers(ctx);

    await handlers.GET(
      new Request('http://localhost/api/__mockingpug/requestBypass'),
      plainParams(['__mockingpug', 'requestBypass']),
    );
    await handlers.POST(
      new Request('http://localhost/api/__mockingpug/requestBypass', {
        method: 'POST',
        body: JSON.stringify({ method: 'GET', pathname: '/api/user/1', bypassed: true }),
      }),
      plainParams(['__mockingpug', 'requestBypass']),
    );

    expect(ctx.requestLog.list()).toHaveLength(0);
  });

  it('devtools override calls are never written to ctx.requestLog', async () => {
    const { RequestLog } = await import('../../src/query/index.js');
    const ctx = await makeContext(1);
    ctx.requestLog = new RequestLog();
    const handlers = createNextHandlers(ctx);

    await handlers.GET(
      new Request('http://localhost/api/__mockingpug/override/user'),
      plainParams(['__mockingpug', 'override', 'user']),
    );
    await handlers.POST(
      new Request('http://localhost/api/__mockingpug/override/user', {
        method: 'POST',
        body: JSON.stringify({ delayNext: 0 }),
      }),
      plainParams(['__mockingpug', 'override', 'user']),
    );

    expect(ctx.requestLog.list()).toHaveLength(0);
  });

  it('GET __mockingpug/snapshot returns every entity as { meta, records }', async () => {
    const ctx = await makeContext(2);
    const handlers = createNextHandlers(ctx);

    const res = await handlers.GET(
      new Request('http://localhost/api/__mockingpug/snapshot'),
      plainParams(['__mockingpug', 'snapshot']),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { snapshot: Record<string, { records: unknown[] }> };
    expect(body.snapshot.user!.records).toHaveLength(2);
  });

  it('POST __mockingpug/snapshot restores entities and returns updated entity counts', async () => {
    const ctx = await makeContext(2);
    const handlers = createNextHandlers(ctx);

    const exportRes = await handlers.GET(
      new Request('http://localhost/api/__mockingpug/snapshot'),
      plainParams(['__mockingpug', 'snapshot']),
    );
    const { snapshot } = (await exportRes.json()) as { snapshot: Record<string, { meta: unknown; records: unknown[] }> };
    snapshot.user!.records = [{ id: 1, name: 'Imported' }, { id: 2, name: 'Imported Too' }, { id: 3, name: 'Extra' }];

    const importRes = await handlers.POST(
      new Request('http://localhost/api/__mockingpug/snapshot', { method: 'POST', body: JSON.stringify(snapshot) }),
      plainParams(['__mockingpug', 'snapshot']),
    );
    expect(importRes.status).toBe(200);
    expect((await importRes.json()) as { entities: Record<string, number> }).toEqual({ entities: { user: 3 } });

    const stored = await ctx.store.load('user');
    expect(stored!.records).toHaveLength(3);
    expect(stored!.records[2]).toMatchObject({ name: 'Extra' });
  });

  it('POST __mockingpug/snapshot silently skips entity names not in ctx.schemas', async () => {
    const ctx = await makeContext(1);
    const handlers = createNextHandlers(ctx);

    const res = await handlers.POST(
      new Request('http://localhost/api/__mockingpug/snapshot', {
        method: 'POST',
        body: JSON.stringify({ nonexistent: { meta: {}, records: [{ id: 1 }] } }),
      }),
      plainParams(['__mockingpug', 'snapshot']),
    );
    expect(res.status).toBe(200);
    expect(await ctx.store.listEntities()).not.toContain('nonexistent');
  });

  it('invariant: no devtools sub-route is ever subject to runtime.errorRate/delay', async () => {
    // A high delay makes the assertion meaningful (a bypassed route returns
    // near-instantly) without actually waiting that long in a passing run.
    const ctx = await makeContext(2);
    ctx.runtime = { errorRate: 1, delay: 2000 };
    const handlers = createNextHandlers(ctx);
    const stored = await ctx.store.load('user');
    const id = String(stored!.records[0]!.id);

    const calls: Array<{ label: string; run: () => Promise<Response> }> = [
      { label: 'GET __mockingpug', run: () => handlers.GET(new Request('http://localhost/api/__mockingpug'), plainParams(['__mockingpug'])) },
      {
        label: 'POST __mockingpug/runtime',
        run: () =>
          handlers.POST(
            new Request('http://localhost/api/__mockingpug/runtime', { method: 'POST', body: '{}' }),
            plainParams(['__mockingpug', 'runtime']),
          ),
      },
      {
        label: 'GET __mockingpug/records/:entity',
        run: () =>
          handlers.GET(
            new Request('http://localhost/api/__mockingpug/records/user'),
            plainParams(['__mockingpug', 'records', 'user']),
          ),
      },
      {
        label: 'PUT __mockingpug/records/:entity/:id',
        run: () =>
          handlers.PUT(
            new Request(`http://localhost/api/__mockingpug/records/user/${id}`, { method: 'PUT', body: '{}' }),
            plainParams(['__mockingpug', 'records', 'user', id]),
          ),
      },
      {
        label: 'POST __mockingpug/reset/:entity',
        run: () =>
          handlers.POST(
            new Request('http://localhost/api/__mockingpug/reset/user', { method: 'POST' }),
            plainParams(['__mockingpug', 'reset', 'user']),
          ),
      },
      {
        label: 'GET __mockingpug/requests',
        run: () =>
          handlers.GET(new Request('http://localhost/api/__mockingpug/requests'), plainParams(['__mockingpug', 'requests'])),
      },
      {
        label: 'POST __mockingpug/requests/clear',
        run: () =>
          handlers.POST(
            new Request('http://localhost/api/__mockingpug/requests/clear', { method: 'POST' }),
            plainParams(['__mockingpug', 'requests', 'clear']),
          ),
      },
      {
        label: 'GET __mockingpug/override/:entity',
        run: () =>
          handlers.GET(
            new Request('http://localhost/api/__mockingpug/override/user'),
            plainParams(['__mockingpug', 'override', 'user']),
          ),
      },
      {
        label: 'POST __mockingpug/override/:entity',
        run: () =>
          handlers.POST(
            new Request('http://localhost/api/__mockingpug/override/user', { method: 'POST', body: '{}' }),
            plainParams(['__mockingpug', 'override', 'user']),
          ),
      },
      {
        label: 'GET __mockingpug/requestBypass',
        run: () =>
          handlers.GET(
            new Request('http://localhost/api/__mockingpug/requestBypass'),
            plainParams(['__mockingpug', 'requestBypass']),
          ),
      },
      {
        label: 'POST __mockingpug/requestBypass',
        run: () =>
          handlers.POST(
            new Request(`http://localhost/api/__mockingpug/requestBypass`, { method: 'POST', body: JSON.stringify({ method: 'GET', pathname: `/api/user/${id}`, bypassed: true }) }),
            plainParams(['__mockingpug', 'requestBypass']),
          ),
      },
      {
        label: 'GET __mockingpug/snapshot',
        run: () =>
          handlers.GET(new Request('http://localhost/api/__mockingpug/snapshot'), plainParams(['__mockingpug', 'snapshot'])),
      },
      {
        label: 'POST __mockingpug/snapshot',
        run: () =>
          handlers.POST(
            new Request('http://localhost/api/__mockingpug/snapshot', { method: 'POST', body: '{}' }),
            plainParams(['__mockingpug', 'snapshot']),
          ),
      },
    ];

    for (const { label, run } of calls) {
      const startedAt = Date.now();
      const res = await run();
      const elapsedMs = Date.now() - startedAt;
      expect(res.status, `${label} should never fail from runtime.errorRate`).toBeLessThan(500);
      expect(elapsedMs, `${label} should never wait for runtime.delay`).toBeLessThan(2000);
    }
  });

  it('devtools snapshot calls are never written to ctx.requestLog', async () => {
    const { RequestLog } = await import('../../src/query/index.js');
    const ctx = await makeContext(1);
    ctx.requestLog = new RequestLog();
    const handlers = createNextHandlers(ctx);

    await handlers.GET(
      new Request('http://localhost/api/__mockingpug/snapshot'),
      plainParams(['__mockingpug', 'snapshot']),
    );
    await handlers.POST(
      new Request('http://localhost/api/__mockingpug/snapshot', { method: 'POST', body: '{}' }),
      plainParams(['__mockingpug', 'snapshot']),
    );

    expect(ctx.requestLog.list()).toHaveLength(0);
  });

  it('GET __mockingpug/docs renders a live HTML API reference from the loaded schemas', async () => {
    const ctx = await makeContext(1);
    const handlers = createNextHandlers(ctx);
    const res = await handlers.GET(
      new Request('http://localhost/api/__mockingpug/docs'),
      plainParams(['__mockingpug', 'docs']),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const html = await res.text();
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('<section id="entity-user"');
    // The server URL in the rendered curl examples is derived from the actual request path, not a hardcoded baseUrl.
    expect(html).toContain("curl -X GET &#39;/api/user/1&#39;");
  });

  it('GET __mockingpug/docs returns a 404 (same as any unknown devtools route) when ctx.docs.enabled is false', async () => {
    const ctx = await makeContext(1);
    ctx.docs = { enabled: false };
    const handlers = createNextHandlers(ctx);
    const res = await handlers.GET(
      new Request('http://localhost/api/__mockingpug/docs'),
      plainParams(['__mockingpug', 'docs']),
    );
    expect(res.status).toBe(404);
  });

  it('GET __mockingpug/docs works when mounted under a custom baseUrl, derived from the request itself', async () => {
    const ctx = await makeContext(1);
    const handlers = createNextHandlers(ctx);
    const res = await handlers.GET(
      new Request('http://localhost/backend/__mockingpug/docs'),
      plainParams(['__mockingpug', 'docs']),
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("curl -X GET &#39;/backend/user/1&#39;");
  });

  it('devtools docs calls are never written to ctx.requestLog', async () => {
    const { RequestLog } = await import('../../src/query/index.js');
    const ctx = await makeContext(1);
    ctx.requestLog = new RequestLog();
    const handlers = createNextHandlers(ctx);

    await handlers.GET(new Request('http://localhost/api/__mockingpug/docs'), plainParams(['__mockingpug', 'docs']));

    expect(ctx.requestLog.list()).toHaveLength(0);
  });
});
