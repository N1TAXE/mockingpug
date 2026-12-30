import { afterEach, describe, expect, it, vi } from 'vitest';
import { forwardToTarget } from '../../src/next/forward.js';

afterEach(() => vi.unstubAllGlobals());

function stubFetch(response = new Response('ok')) {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => response);
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('forwardToTarget', () => {
  it.each([
    ['decoded params', ['files', 'a/b?c']],
    ['encoded params', ['files', 'a%2Fb%3Fc']],
  ])('keeps the original encoding with %s', async (_name, segments) => {
    const fetchMock = stubFetch();
    await forwardToTarget(new Request('http://localhost/api/files/a%2Fb%3Fc?x=1'), 'https://real.dev/v1', segments);
    expect(fetchMock.mock.calls[0]![0]).toBe('https://real.dev/v1/files/a%2Fb%3Fc?x=1');
  });

  it('encodes a segment that is not in the URL (rewritten request)', async () => {
    const fetchMock = stubFetch();
    await forwardToTarget(new Request('http://localhost/other'), 'https://real.dev', ['a?b']);
    expect(fetchMock.mock.calls[0]![0]).toBe('https://real.dev/a%3Fb');
  });

  it('refuses to climb above the target path', async () => {
    const fetchMock = stubFetch();
    for (const dots of ['..', '%2e%2E', '.']) {
      const res = await forwardToTarget(new Request('http://localhost/api/x'), 'https://real.dev/v1', [dots, 'admin']);
      expect(res.status).toBe(400);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns the backend's redirect instead of following it", async () => {
    const fetchMock = stubFetch(new Response(null, { status: 302, headers: { location: '/login' } }));
    const res = await forwardToTarget(new Request('http://localhost/api/me'), 'https://real.dev', ['me']);
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/login');
  });
});
