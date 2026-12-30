import { describe, expect, it } from 'vitest';
import { browserCommand } from '../../src/cli/browser.js';

describe('browserCommand', () => {
  it('never goes through cmd on Windows and keeps the URL as one argument', () => {
    const [cmd, args] = browserCommand('https://x.dev/p?a=1&calc', 'win32')!;
    expect(cmd.toLowerCase()).toMatch(/system32.rundll32\.exe$/);
    expect(args).toEqual(['url.dll,FileProtocolHandler', 'https://x.dev/p?a=1&calc']);
  });

  it('uses the platform opener elsewhere', () => {
    expect(browserCommand('http://x.dev/', 'darwin')).toEqual(['open', ['http://x.dev/']]);
    expect(browserCommand('http://x.dev/', 'linux')).toEqual(['xdg-open', ['http://x.dev/']]);
  });

  it('opens only http(s)', () => {
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'C:\\Windows\\calc.exe', '--help', '']) {
      expect(browserCommand(url)).toBeUndefined();
    }
  });
});
