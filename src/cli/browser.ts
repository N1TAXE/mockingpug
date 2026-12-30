import { spawn } from 'node:child_process';
import { join } from 'node:path';

/**
 * The program and arguments that open `url` in the default browser, or
 * `undefined` when it isn't an http(s) URL. The URL can come from a server or a
 * repo file, so it must never reach a shell: on Windows that rules out
 * `cmd /c start`, where `&` in a URL starts a second command.
 */
export function browserCommand(url: string, platform: NodeJS.Platform = process.platform): [string, string[]] | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;

  if (platform === 'win32') {
    // Absolute path: Windows looks in the current folder first, which may be someone else's repo.
    const rundll = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe');
    return [rundll, ['url.dll,FileProtocolHandler', parsed.href]];
  }
  return [platform === 'darwin' ? 'open' : 'xdg-open', [parsed.href]];
}

/** Best-effort: callers always print the URL too, so a machine with no browser still works. */
export function launchBrowser(url: string): void {
  const command = browserCommand(url);
  if (!command) return;
  // Detached + unref so the CLI can exit without waiting on the browser.
  const child = spawn(command[0], command[1], { stdio: 'ignore', detached: true });
  child.on('error', () => {});
  child.unref();
}
