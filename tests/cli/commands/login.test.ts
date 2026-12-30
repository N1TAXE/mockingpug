import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { login } from '../../../src/cli/commands/login.js';
import { open } from '../../../src/cli/commands/open.js';
import { CloudError, deviceStart, pollToken } from '../../../src/cli/cloud/client.js';
import { readLinkFile, writeAuthConfig } from '../../../src/cli/cloud/config.js';

const child = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('node:child_process', async (original) => ({ ...(await original<object>()), spawn: vi.fn(() => child.current) }));
vi.mock('../../../src/cli/cloud/client.js', async (original) => ({ ...(await original<object>()), deviceStart: vi.fn(), pollToken: vi.fn() }));
vi.mock('../../../src/cli/cloud/config.js', async (original) => ({ ...(await original<object>()), writeAuthConfig: vi.fn(), readLinkFile: vi.fn() }));

const device = { deviceCode: 'd', userCode: 'WXYZ', verificationUri: 'u', verificationUriComplete: 'https://x.dev/device?c=1&calc', expiresIn: 300, interval: 0 };
const cloudError = () => new CloudError('CLOUD-REQUEST', 'nope', 400);

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 1000 });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  child.current = Object.assign(new EventEmitter(), { unref: vi.fn() });
  vi.mocked(deviceStart).mockResolvedValue(device);
  return () => { vi.useRealTimers(); vi.restoreAllMocks(); };
});

describe('login', () => {
  it('opens the verification page without a shell and survives a machine with no browser', async () => {
    vi.mocked(pollToken).mockResolvedValue({ status: 'granted', value: { token: 't' } as never });
    expect(await login()).toMatchObject({ ok: true, messages: ['signed in as your account'] });
    const [cmd, args, options] = vi.mocked(spawn).mock.calls[0]!;
    expect(cmd).not.toMatch(/cmd|sh$/);
    expect(args.at(-1)).toBe(device.verificationUriComplete);
    expect(options.shell).toBeUndefined();
    expect(() => (child.current as EventEmitter).emit('error', new Error('ENOENT'))).not.toThrow();
  });

  it('does not launch anything for a non-http address from the server', async () => {
    vi.mocked(deviceStart).mockResolvedValue({ ...device, verificationUriComplete: 'file:///C:/Windows/calc.exe' });
    vi.mocked(pollToken).mockResolvedValue({ status: 'expired' });
    expect((await login()).messages[0]).toContain('expired');
    expect(spawn).not.toHaveBeenCalled();
    expect(writeAuthConfig).not.toHaveBeenCalled();
  });

  it('reports cloud errors and a timeout as messages', async () => {
    vi.mocked(pollToken).mockRejectedValueOnce(cloudError());
    expect((await login({ open: false })).messages).toEqual(['login failed: nope']);
    vi.mocked(deviceStart).mockResolvedValueOnce({ ...device, expiresIn: 0 });
    expect((await login({ open: false })).messages[0]).toContain('timed out');
    vi.mocked(deviceStart).mockRejectedValueOnce(cloudError());
    expect((await login({ open: false })).messages).toEqual(['login failed: nope']);
  });
});

it('open launches the project page in the browser by default', async () => {
  vi.mocked(readLinkFile).mockResolvedValue({ projectId: 'proj_abc' });
  expect((await open('.', 'api')).ok).toBe(true);
  expect(vi.mocked(spawn).mock.calls[0]![1].at(-1)).toMatch(/\/p\/proj_abc\/api$/);
});
