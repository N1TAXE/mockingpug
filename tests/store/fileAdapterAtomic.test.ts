import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fail = vi.hoisted(() => ({ write: false, rename: undefined as string | undefined }));
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return {
    ...fs,
    // A crash midway: half of the content reaches the disk.
    writeFile: async (path: string, data: string, options: 'utf-8') => {
      await fs.writeFile(path, fail.write ? data.slice(0, 10) : data, options);
      if (fail.write) throw new Error('disk full');
    },
    rename: async (from: string, to: string) => {
      if (fail.rename) throw Object.assign(new Error('locked'), { code: fail.rename });
      await fs.rename(from, to);
    },
  };
});
const { FileStoreAdapter } = await import('../../src/store/fileAdapter.js');

const entity = (id: number) => ({ meta: { amount: 1, fieldsHash: {}, fixturesHash: '', literalHash: '', literalCount: 0 }, records: [{ id }] });
let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'mpug-atomic-')); Object.assign(fail, { write: false, rename: undefined }); });
afterEach(() => rm(dir, { recursive: true, force: true }));

it('a write that dies midway leaves the previous data and no temp file', async () => {
  const store = new FileStoreAdapter(dir);
  await store.save('user', entity(1));
  fail.write = true;
  await expect(store.save('user', entity(2))).rejects.toMatchObject({ code: 'MP-STORE-002' });
  expect((await store.load('user'))!.records).toEqual([{ id: 1 }]);
  expect(await readdir(dir)).toEqual(['user.json']);
});

it('still saves when Windows refuses to replace an open file', async () => {
  const store = new FileStoreAdapter(dir);
  await store.save('user', entity(1));
  fail.rename = 'EPERM';
  await store.save('user', entity(2));
  expect(JSON.parse(await readFile(join(dir, 'user.json'), 'utf-8')).records).toEqual([{ id: 2 }]);
  expect(await readdir(dir)).toEqual(['user.json']);
});
