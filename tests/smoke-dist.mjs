// Checks the built `dist/` as an installed package would see it. Run after `npm run build`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// `next/server` resolves only through a bundler (Next has no `exports` map), so do what Next's own does.
// Encoded: Node 20 cuts a `data:` URL at `?`.
register(`data:text/javascript,${encodeURIComponent("export const resolve = (s, c, next) => next(s === 'next/server' ? 'next/server.js' : s, c);")}`);

const { exports } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8'));
for (const { import: file } of Object.values(exports)) await import(new URL(`../${file}`, import.meta.url));

// `node_modules/.bin/mpug` is a symlink on Linux and macOS (and pnpm links whole folders):
// the CLI must notice it was launched through one, not exit 0 having done nothing.
const tmp = mkdtempSync(join(tmpdir(), 'mpug-smoke-'));
symlinkSync(fileURLToPath(new URL('../dist', import.meta.url)), join(tmp, 'dist'), 'junction');
const mpug = (...args) => spawnSync(process.execPath, [join(tmp, 'dist', 'cli', 'bin.js'), ...args], { cwd: tmp, encoding: 'utf-8' });
const good = mpug('generators');
const bad = mpug('no-such-command');
rmSync(join(tmp, 'dist'));
rmSync(tmp, { recursive: true });
assert.equal(good.status, 0, good.stderr);
assert.match(good.stdout, /uuid/, 'the CLI printed nothing when launched through a symlink');
assert.notEqual(bad.status, 0, 'a failed command must not exit with 0');

console.log(`ok: ${Object.keys(exports).length} entries`);
