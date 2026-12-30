// Checks the built package, not the sources: `npm run build && node tests/smoke-dist.mjs`.
// Every entry is bundled on its own (`splitting: false`), so state kept in a
// module is a separate copy in each of them. Unit tests import `src` and can't see that.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// `next/server` resolves only through a bundler (Next has no `exports` map), so do what Next's own does.
register('data:text/javascript,' + encodeURIComponent(`export const resolve = (s, c, next) => next(s === 'next/server' ? 'next/server.js' : s, c);`)); // encoded: Node 20 cuts a data URL at `?`

const { exports } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8'));
const entries = {};
for (const [subpath, target] of Object.entries(exports)) {
  // Resolved through the package's own `exports`, like in a user's project.
  entries[subpath] = await import(subpath.replace('.', 'mockingpug'));
  assert.ok(Object.keys(entries[subpath]).length > 0, `${subpath} exports nothing`);

  if (!['./cli', './next', './vite'].includes(subpath)) {
    const code = readFileSync(new URL(`../${target.import}`, import.meta.url), 'utf-8');
    assert.doesNotMatch(code, /(?:from|import)\s*\(?["'](?:node:|fs["'/]|path["'])/, `${subpath} runs in a browser but imports a Node builtin`);
  }
}

const { MemoryStoreAdapter, generateAll } = entries['./react'];
const schemas = { user: { name: 'user', file: 'x', amount: 1, data: { id: { kind: 'uuid' } } } };
const store = new MemoryStoreAdapter();
await generateAll(schemas, store, { seed: 's' });
const pagination = { strategy: false, params: {}, defaultLimit: 20, maxLimit: 100, envelope: false };
const controller = entries['./devtools-core'].createRuntimeController({ schemas, store, seed: 's', pagination });

for (const transport of ['./react', './vue', './native']) {
  controller.bypassEntity('user');
  assert.ok(controller.isEntityBypassed('user'));
  entries[transport].unbypass('user');
  assert.ok(!controller.isEntityBypassed('user'), `${transport} and devtools-core don't share the bypass state`);
}

// Writes through two entries at once: the queue lives on the store, not in a module.
const { createNextHandlers } = entries['./next'];
const { executeGraphQL } = entries['./graphql'];
const ctx = { schemas, store, seed: 's', pagination };
const post = () => createNextHandlers(ctx).POST(new Request('http://x/api/user', { method: 'POST', body: '{}' }), { params: { mock: ['user'] } });
const create = () => executeGraphQL({ query: 'mutation { createUser(input: {}) { id } }' }, ctx);
await Promise.all([post(), create(), post(), create()]);
const ids = (await store.load('user')).records.map((r) => r.id);
assert.equal(new Set(ids).size, 5, `expected 5 different records, got ${ids}`);

// `node_modules/.bin/mpug` is a symlink on Linux and macOS (and pnpm links whole folders):
// the CLI must notice it was launched through one, not exit 0 having done nothing.
const tmp = mkdtempSync(join(tmpdir(), 'mpug-smoke-'));
symlinkSync(fileURLToPath(new URL('../dist', import.meta.url)), join(tmp, 'dist'), 'junction');
const cli = spawnSync(process.execPath, [join(tmp, 'dist', 'cli', 'bin.js'), 'generators'], { encoding: 'utf-8' });
rmSync(join(tmp, 'dist'));
rmSync(tmp, { recursive: true });
assert.equal(cli.status, 0, cli.stderr);
assert.match(cli.stdout, /uuid/, 'the CLI printed nothing when launched through a symlink');

console.log(`ok: ${Object.keys(exports).length} entries`);
