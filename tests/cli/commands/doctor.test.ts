import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { doctor } from '../../../src/cli/commands/doctor.js';
import { generate } from '../../../src/cli/commands/generate.js';

let dir: string;

async function writeFiles(files: Record<string, string>): Promise<void> {
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = join(dir, relPath);
    await mkdir(join(fullPath, '..'), { recursive: true });
    await writeFile(fullPath, content, 'utf-8');
  }
}

const validProject = {
  'mock/api/user/schema.json': JSON.stringify({
    amount: 10,
    data: { id: 'number.increment', name: 'username.FS', email: 'email[gmail.com]', role: 'role', posts: 'data.blogpost' },
  }),
  'mock/api/blogpost/schema.json': JSON.stringify({
    amount: 10,
    data: { id: 'uuid', title: 'lorem.32', author: 'data.user.id' },
  }),
  'mock/data/role.json': JSON.stringify([{ value: 'ADMIN', max: 5 }, { value: 'USER', chance: 0.9 }]),
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mockingpug-doctor-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('doctor', () => {
  it('passes on the real mock/ example (user, blogpost, role)', async () => {
    await writeFiles(validProject);
    const result = await doctor(dir);
    expect(result.ok).toBe(true);
    expect(result.messages[0]).toContain('2 entities validated OK');
    expect(result.warnings).toEqual([]);
  });

  it('fails with a clear message on an unknown generator type', async () => {
    await writeFiles({ 'mock/api/user/schema.json': JSON.stringify({ amount: 1, data: { email: 'emial' } }) });
    const result = await doctor(dir);
    expect(result.ok).toBe(false);
    expect(result.messages[0]).toContain('unknown generator type');
  });

  it('fails on an unresolvable cross-entity reference cycle', async () => {
    await writeFiles({
      'mock/api/a/schema.json': JSON.stringify({ amount: 1, data: { bRef: 'data.b.id' } }),
      'mock/api/b/schema.json': JSON.stringify({ amount: 1, data: { aRef: 'data.a.id' } }),
    });
    const result = await doctor(dir);
    expect(result.ok).toBe(false);
    expect(result.messages[0]).toContain('circular reference');
  });

  async function removeBlogpostSchema(): Promise<void> {
    // Delete the "blogpost" schema AND the "posts" field on "user" that
    // referenced it, otherwise doctor's validateEntitiesExist() would fail
    // first with a dangling-reference error instead of reaching orphan
    // detection.
    await rm(join(dir, 'mock', 'api', 'blogpost'), { recursive: true, force: true });
    await writeFiles({
      'mock/api/user/schema.json': JSON.stringify({
        amount: 10,
        data: { id: 'number.increment', name: 'username.FS', email: 'email[gmail.com]', role: 'role' },
      }),
    });
  }

  it('warns (but does not fail by default) about orphan entities left in the store', async () => {
    await writeFiles(validProject);
    await generate(dir);
    await removeBlogpostSchema();

    const result = await doctor(dir);
    expect(result.ok).toBe(true);
    expect(result.warnings[0]).toContain('blogpost');
  });

  it('--strict promotes orphan warnings to a hard failure', async () => {
    await writeFiles(validProject);
    await generate(dir);
    await removeBlogpostSchema();

    const result = await doctor(dir, { strict: true });
    expect(result.ok).toBe(false);
  });

  it('reports 0 warnings when using the memory adapter (no store to inspect for orphans)', async () => {
    await writeFiles(validProject);
    await writeFile(join(dir, 'mock.config.js'), "module.exports = { persist: { adapter: 'memory' } };", 'utf-8');
    const result = await doctor(dir);
    expect(result.warnings).toEqual([]);
  });

  it('warns when an entity\'s amount exceeds limits.maxAmount', async () => {
    await writeFiles(validProject);
    await writeFile(join(dir, 'mock.config.js'), 'module.exports = { limits: { maxAmount: 5 } };', 'utf-8');
    const result = await doctor(dir);
    expect(result.ok).toBe(true);
    expect(result.warnings.some((w) => w.includes('maxAmount'))).toBe(true);
  });

  it('--strict promotes a maxAmount warning to a hard failure', async () => {
    await writeFiles(validProject);
    await writeFile(join(dir, 'mock.config.js'), 'module.exports = { limits: { maxAmount: 5 } };', 'utf-8');
    const result = await doctor(dir, { strict: true });
    expect(result.ok).toBe(false);
  });

  it('warns when an array field\'s count exceeds limits.maxArrayDepth', async () => {
    await writeFiles({
      'mock/api/user/schema.json': JSON.stringify({
        amount: 1,
        data: { tags: 'array[lorem.8].10' },
      }),
    });
    await writeFile(join(dir, 'mock.config.js'), 'module.exports = { limits: { maxArrayDepth: 3 } };', 'utf-8');
    const result = await doctor(dir);
    expect(result.ok).toBe(true);
    expect(result.warnings.some((w) => w.includes('maxArrayDepth'))).toBe(true);
  });

  it('does not warn about limits when the schema stays within them', async () => {
    await writeFiles(validProject);
    const result = await doctor(dir);
    expect(result.warnings).toEqual([]);
  });

  it('warns when a literal record is missing a required schema field', async () => {
    await writeFiles({
      'mock/api/category/schema.json': JSON.stringify({
        amount: 3,
        data: { id: 'number.increment', name: 'lorem.16', slug: 'lorem.16' },
        literal: [{ id: 1, name: 'VKontakte' }],
      }),
    });
    const result = await doctor(dir);
    expect(result.ok).toBe(true);
    expect(result.warnings.some((w) => w.includes('literal[0]') && w.includes('"slug"'))).toBe(true);
  });

  it('warns when a literal record field has the wrong JS type for its generator kind', async () => {
    await writeFiles({
      'mock/api/category/schema.json': JSON.stringify({
        amount: 3,
        data: { id: 'number.increment', name: 'lorem.16' },
        literal: [{ id: 'not-a-number', name: 'VKontakte' }],
      }),
    });
    const result = await doctor(dir);
    expect(result.ok).toBe(true);
    expect(result.warnings.some((w) => w.includes('literal[0].id') && w.includes('should be a number'))).toBe(true);
  });

  it('does not warn about a well-formed literal record', async () => {
    await writeFiles({
      'mock/api/category/schema.json': JSON.stringify({
        amount: 3,
        data: { id: 'number.increment', name: 'lorem.16' },
        literal: [{ id: 1, name: 'VKontakte' }],
      }),
    });
    const result = await doctor(dir);
    expect(result.warnings).toEqual([]);
  });

  it('checks a literal record against a multi-pick field\'s projected names, not its own schema key', async () => {
    await writeFiles({
      'mock/api/product/schema.json': JSON.stringify({
        amount: 5,
        data: { id: 'number.increment', name: 'lorem.16' },
      }),
      'mock/api/order/schema.json': JSON.stringify({
        amount: 3,
        data: { orderId: 'uuid', product: 'data.product.[id,name]' },
        literal: [{ orderId: 'abc', id: 1, name: 'Pinned Product' }],
      }),
    });
    const result = await doctor(dir);
    expect(result.ok).toBe(true);
    // The projected names ("id"/"name") are checked, not the schema key ("product").
    expect(result.warnings).toEqual([]);
  });

  it('warns when a literal record is missing a multi-pick field\'s projected name', async () => {
    await writeFiles({
      'mock/api/product/schema.json': JSON.stringify({
        amount: 5,
        data: { id: 'number.increment', name: 'lorem.16' },
      }),
      'mock/api/order/schema.json': JSON.stringify({
        amount: 3,
        data: { orderId: 'uuid', product: 'data.product.[id,name]' },
        literal: [{ orderId: 'abc', id: 1 }],
      }),
    });
    const result = await doctor(dir);
    expect(result.ok).toBe(true);
    expect(result.warnings.some((w) => w.includes('literal[0]') && w.includes('"name"'))).toBe(true);
  });

  it('does not require a literal record to carry a conditional field\'s literal-typed value', async () => {
    await writeFiles({
      'mock/api/article/schema.json': JSON.stringify({
        amount: 3,
        data: {
          status: 'enum[scheduled,published]',
          publishedAt: { when: { status: 'scheduled' }, then: null, else: 'date.past' },
        },
        literal: [{ status: 'scheduled', publishedAt: null }],
      }),
    });
    const result = await doctor(dir);
    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);
  });

  it('warns when a literal record is missing a conditional field', async () => {
    await writeFiles({
      'mock/api/article/schema.json': JSON.stringify({
        amount: 3,
        data: {
          status: 'enum[scheduled,published]',
          publishedAt: { when: { status: 'scheduled' }, then: null, else: 'date.past' },
        },
        literal: [{ status: 'scheduled' }],
      }),
    });
    const result = await doctor(dir);
    expect(result.ok).toBe(true);
    expect(result.warnings.some((w) => w.includes('literal[0]') && w.includes('"publishedAt"'))).toBe(true);
  });

  it('rejects literal.length greater than amount', async () => {
    await writeFiles({
      'mock/api/category/schema.json': JSON.stringify({
        amount: 1,
        data: { id: 'number.increment' },
        literal: [{ id: 1 }, { id: 2 }],
      }),
    });
    const result = await doctor(dir);
    expect(result.ok).toBe(false);
    expect(result.messages[0]).toContain('literal');
  });

  it.each([
    ['a ref to a missing field', { x: 'data.user.nmae' }, 'MP-VALID-007'],
    ['a relation inside a nested object', { meta: { userId: 'data.user.id' } }, 'MP-VALID-010'],
    ['a renamed ref to a missing field', { x: { kind: 'ref', entity: 'user', fields: { a: 'nmae' } } }, 'MP-VALID-007'],
  ])('fails on %s, exactly where generate fails', async (_name, data, code) => {
    await writeFiles({
      'mock/api/user/schema.json': JSON.stringify({ amount: 2, data: { id: 'uuid' } }),
      'mock/api/post/schema.json': JSON.stringify({ amount: 2, data: { id: 'uuid', ...data } }),
    });
    const result = await doctor(dir);
    expect(result.ok).toBe(false);
    expect(result.warnings.join()).toContain(code);
    expect((await generate(dir)).ok).toBe(false);
  });

  it('accepts what only the cloud editor forbids (hyphenated names, a literal-only table)', async () => {
    await writeFiles({
      'mock/api/blog-post/schema.json': JSON.stringify({ amount: 1, data: { id: 'uuid', 'x-tag': 'lorem' } }),
      'mock/api/plan/schema.json': JSON.stringify({ amount: 1, data: {}, literal: [{ id: 1 }] }),
    });
    expect((await doctor(dir)).ok).toBe(true);
    expect((await generate(dir)).ok).toBe(true);
  });

  describe('--assert-prod-safe', () => {
    it('passes when the build output has no mock markers', async () => {
      await writeFiles(validProject);
      const buildDir = join(dir, 'build-clean');
      await mkdir(buildDir, { recursive: true });
      await writeFile(join(buildDir, 'main.js'), 'console.log("real app code");', 'utf-8');

      const result = await doctor(dir, { assertProdSafe: buildDir });
      expect(result.ok).toBe(true);
      expect(result.messages.some((m) => m.includes('--assert-prod-safe'))).toBe(true);
    });

    it('fails when the MSW service worker script is present in the build output', async () => {
      await writeFiles(validProject);
      const buildDir = join(dir, 'build-leaky');
      await mkdir(buildDir, { recursive: true });
      await writeFile(join(buildDir, 'mockServiceWorker.js'), '/* msw */', 'utf-8');

      const result = await doctor(dir, { assertProdSafe: buildDir });
      expect(result.ok).toBe(false);
      expect(result.warnings.some((w) => w.includes('mockServiceWorker.js'))).toBe(true);
    });

    it('fails when a bundled chunk still references mockingpug/dist/react', async () => {
      await writeFiles(validProject);
      const buildDir = join(dir, 'build-leaky-2');
      await mkdir(buildDir, { recursive: true });
      await writeFile(join(buildDir, 'chunk.js'), '//# sourceMappingURL relates to mockingpug/dist/react/index.js', 'utf-8');

      const result = await doctor(dir, { assertProdSafe: buildDir });
      expect(result.ok).toBe(false);
      expect(result.warnings.some((w) => w.includes('mockingpug/dist/react'))).toBe(true);
    });

    it.each([
      ['a missing directory', 'does-not-exist', 'could not read'],
      ['a directory with no build files', 'build-empty', 'nothing was checked'],
      ['no value', '', 'needs the build output directory'],
    ])('fails on %s: a gate that checked nothing must not pass', async (_name, sub, message) => {
      await writeFiles(validProject);
      await mkdir(join(dir, 'build-empty'), { recursive: true });
      await writeFile(join(dir, 'build-empty', 'logo.png'), 'x', 'utf-8');

      const result = await doctor(dir, { assertProdSafe: sub && join(dir, sub) });
      expect(result.ok).toBe(false);
      expect(result.warnings.join()).toContain(message);
    });

    it('also runs with --json', async () => {
      await writeFiles(validProject);
      const buildDir = join(dir, 'build-leaky-json');
      await mkdir(buildDir, { recursive: true });
      await writeFile(join(buildDir, 'mockServiceWorker.js'), '/* msw */', 'utf-8');
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});

      const result = await doctor(dir, { json: true, assertProdSafe: buildDir });
      const issues = JSON.parse(String(log.mock.calls[0]![0]));
      log.mockRestore();
      expect(result.ok).toBe(false);
      expect(issues).toEqual([expect.objectContaining({ code: 'MP-PROD-001' })]);
    });
  });

  describe('--json (R6/R3 parity)', () => {
    it('prints [] and exits ok for a valid project', async () => {
      await writeFiles(validProject);
      const logs: string[] = [];
      const spy = vi.spyOn(console, 'log').mockImplementation((m?: unknown) => void logs.push(String(m)));
      try {
        const result = await doctor(dir, { json: true });
        expect(result.ok).toBe(true);
        expect(JSON.parse(logs.join('\n'))).toEqual([]);
      } finally {
        spy.mockRestore();
      }
    });

    it('emits issues as JSON and exits non-ok for a broken schema', async () => {
      await writeFiles({ 'mock/api/user/schema.json': JSON.stringify({ amount: 1, data: { id: 'uuid', u: 'data.nope.id' } }) });
      const logs: string[] = [];
      const spy = vi.spyOn(console, 'log').mockImplementation((m?: unknown) => void logs.push(String(m)));
      try {
        const result = await doctor(dir, { json: true });
        expect(result.ok).toBe(false);
        const issues = JSON.parse(logs.join('\n'));
        expect(Array.isArray(issues)).toBe(true);
        expect(issues.length).toBeGreaterThan(0);
        expect(issues[0]).toHaveProperty('code');
        expect(issues[0]).toHaveProperty('message');
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('routes (R5 §9)', () => {
    it('fails when an authored route references an unknown table', async () => {
      await writeFiles({
        'mock/tables/order.json': JSON.stringify({ amount: 3, data: { id: 'uuid' } }),
        'mock/routes/r.json': JSON.stringify({ id: 'bad', kind: 'list', path: '/x', method: 'GET', from: 'ghost' }),
      });
      const result = await doctor(dir);
      expect(result.ok).toBe(false);
      expect(result.warnings.join('\n')).toContain('MP-ROUTE-011');
    });

    it('warns when a mock route is shadowed by a real App Router handler', async () => {
      await writeFiles({
        'mock/tables/user.json': JSON.stringify({ amount: 1, data: { id: 'uuid' } }),
        'mock/routes/auth.json': JSON.stringify({ id: 'me', kind: 'one', path: '/auth/me', method: 'GET', from: 'user', where: { id: 'me' } }),
        'app/api/auth/me/route.ts': 'export function GET() {}',
      });
      const result = await doctor(dir);
      expect(result.warnings.some((w) => w.includes('shadowed') && w.includes('/auth/me'))).toBe(true);
    });

    it('passes a valid tables/ + routes/ project and reports route count', async () => {
      await writeFiles({
        'mock/tables/order.json': JSON.stringify({ amount: 3, data: { id: 'number.increment', total: 'number.0-9' } }),
        'mock/routes/orders.json': JSON.stringify([
          { id: 'orders_list', kind: 'list', path: '/orders', method: 'GET', from: 'order', select: ['id', 'total'] },
          { id: 'order_get', kind: 'one', path: '/orders/:id', method: 'GET', from: 'order', where: { id: ':id' } },
        ]),
      });
      const result = await doctor(dir);
      expect(result.ok).toBe(true);
      expect(result.messages.some((m) => m.includes('2 routes validated OK'))).toBe(true);
    });
  });
});
