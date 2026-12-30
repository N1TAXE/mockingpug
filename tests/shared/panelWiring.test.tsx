// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type App } from 'vue';
import { DEFAULT_CONFIG } from '../../src/cli/mockConfig.js';
import { createRuntimeController } from '../../src/devtools-core/index.js';
import { generateAll, type SchemaBundle } from '../../src/generator/index.js';
import { MockDevtools as NextMockDevtools } from '../../src/next/MockDevtools.js';
import { createNextHandlers } from '../../src/next/handler.js';
import type { QueryContext } from '../../src/query/index.js';
import { copyToClipboard } from '../../src/shared/clipboard.js';
import { MemoryStoreAdapter } from '../../src/store/memoryAdapter.js';
import { MockDevtools as VueMockDevtools } from '../../src/vue/MockDevtools.js';

vi.mock('../../src/shared/clipboard.js', () => ({ copyToClipboard: vi.fn(async () => {}) }));

/**
 * Every control of the panel, driven through each host that wires it to a real
 * mock: Vue straight to `ctx`, Next over the devtools sub-API of a real Route
 * Handler. The React host has its own suite.
 */
const schemas: SchemaBundle = {
  user: { name: 'user', file: 'x', amount: 2, data: { id: { kind: 'number', mode: 'increment' }, name: { kind: 'username', style: 'FS' } } },
};

let ctx: QueryContext;
let app: App | undefined;

const hosts: Record<string, () => void> = {
  vue: () => {
    const el = document.body.appendChild(document.createElement('div'));
    app = createApp(VueMockDevtools, { ctx, baseUrl: '/api' });
    app.mount(el);
  },
  next: () => {
    const handlers = createNextHandlers(ctx);
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const request = new Request(`http://localhost${input}`, init);
      const mock = new URL(request.url).pathname.split('/').slice(2);
      return handlers[request.method as 'GET'](request, { params: { mock } });
    });
    render(<NextMockDevtools />);
  },
};

const byLabel = <T extends HTMLElement>(label: string) => vi.waitFor(() => {
  const found = document.querySelector<T>(`[aria-label="${label}"]`);
  if (!found) throw new Error(`no element labelled "${label}"`);
  return found;
});
const clickText = (text: string) => [...document.querySelectorAll('button')].find((b) => b.textContent!.trim().startsWith(text))!.click();
async function type(label: string, value: string) {
  const input = await byLabel<HTMLInputElement>(label);
  input.value = value;
  input.dispatchEvent(new Event('change'));
}
const names = async () => (await ctx.store.load('user'))!.records.map((r) => r.name);

beforeEach(async () => {
  const store = new MemoryStoreAdapter();
  await generateAll(schemas, store, { seed: 'wiring' });
  ctx = { schemas, store, seed: 'wiring', pagination: DEFAULT_CONFIG.pagination, runtime: { delay: 0, errorRate: 0 }, target: 'http://real.test' };
  createRuntimeController(ctx);
  URL.createObjectURL = vi.fn(() => 'blob:x');
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});

afterEach(() => {
  app?.unmount();
  app = undefined;
  cleanup();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(Object.keys(hosts))('devtools panel in %s', (host) => {
  it('edits, resets, exports and imports the real store', async () => {
    const original = await names();
    hosts[host]!();
    (await byLabel('Open mockingpug devtools')).click();
    await vi.waitFor(() => expect(document.body.textContent).toContain('Mock Data (1)'));
    clickText('Mock Data');
    (await byLabel('Open user records')).click();

    (await byLabel('Edit user records')).click();
    const rows = (await ctx.store.load('user'))!.records.map(({ id, name }) => ({ id, name }));
    await type('Edit user records as JSON', JSON.stringify([{ ...rows[0], name: 'Edited' }, rows[1]]));
    (await byLabel('Save user changes')).click();
    await vi.waitFor(async () => expect(await names()).toEqual(['Edited', original[1]]));

    (await byLabel('Copy curl for user 1')).click();
    await vi.waitFor(() => expect(copyToClipboard).toHaveBeenCalledWith(expect.stringContaining('/api/user/1')));

    clickText('Export');
    await vi.waitFor(() => expect(URL.createObjectURL).toHaveBeenCalled());
    const exported = await (vi.mocked(URL.createObjectURL).mock.calls[0]![0] as Blob).text();
    expect(JSON.parse(exported).user.records[0].name).toBe('Edited');

    (await byLabel('Reset user')).click();
    await vi.waitFor(async () => expect(await names()).toEqual(original));

    const input = await byLabel<HTMLInputElement>('Import snapshot file');
    Object.defineProperty(input, 'files', { value: [new File([exported], 's.json')] });
    input.dispatchEvent(new Event('change'));
    await vi.waitFor(async () => expect(await names()).toEqual(['Edited', original[1]]));
  });

  it('controls runtime, one-shot overrides and the request log', async () => {
    hosts[host]!();
    ctx.requestLog!.record({ method: 'GET', path: '/api/user?page=1', status: 200, durationMs: 1, timestamp: 1 });
    (await byLabel('Open mockingpug devtools')).click();
    await type('Delay (ms)', '7');
    await vi.waitFor(() => expect(ctx.runtime?.delay).toBe(7));

    await vi.waitFor(() => expect(document.body.textContent).toContain('Mock Data (1)'));
    clickText('Mock Data');
    (await byLabel('Open user records')).click();
    (await byLabel('Fail next user request')).click();
    await vi.waitFor(() => expect(ctx.oneShotOverrides!.peek('user')?.failNext).toBe(true));
    await type('Delay next user request (ms)', '9');
    clickText('Arm');
    await vi.waitFor(() => expect(ctx.oneShotOverrides!.peek('user')?.delayNext).toBe(9));

    (await byLabel('Back to settings')).click();
    clickText('Requests');
    (await byLabel('Use real data for GET /api/user')).click();
    await vi.waitFor(() => expect(ctx.requestBypass!.list()).toEqual(['GET /api/user']));
    (await byLabel('Clear request log')).click();
    await vi.waitFor(() => expect(ctx.requestLog!.list()).toEqual([]));
  });

  it('opens the API docs', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    hosts[host]!();
    (await byLabel('Open mockingpug devtools')).click();
    (await byLabel('API Docs')).click();
    expect(open).toHaveBeenCalledWith(host === 'vue' ? 'blob:x' : '/api/__mockingpug/docs', '_blank', 'noopener,noreferrer');
  });
});
