import { launchBrowser } from '../browser.js';
import { cloudBaseUrl, readLinkFile } from '../cloud/config.js';
import { asCommandFailure, fail, ok, type CommandResult } from '../commandResult.js';

/**
 * Cloud project tabs `mpug open` can deep-link to. The path segment equals the
 * tab name; the bare project page is the default. Keep in sync with the URL
 * scheme in `mockingpug-app` (see R24 handoff).
 */
const TABS = ['schema', 'api', 'data'] as const;
type Tab = (typeof TABS)[number];

export interface OpenOptions {
  /** Injectable opener for tests; defaults to the real browser launcher. */
  open?: (url: string) => void;
}

/**
 * Opens the linked cloud project (or one of its tabs) in the browser.
 * Reads the project id from `.mockingpug/project.json`; the URL always goes to
 * stdout too, so it works even where no browser can be launched (CI, SSH).
 */
export async function open(projectDir: string, tab: string | undefined, options: OpenOptions = {}): Promise<CommandResult> {
  try {
    if (tab !== undefined && !TABS.includes(tab as Tab)) {
      return fail([`unknown tab "${tab}" — use one of: ${TABS.join(', ')} (or omit for the project page)`]);
    }

    const link = await readLinkFile(projectDir);
    if (!link) {
      return fail(['this folder is not linked to a cloud project — run "mockingpug link <projectId>" first']);
    }

    const base = `${cloudBaseUrl()}/p/${encodeURIComponent(link.projectId)}`;
    const url = tab ? `${base}/${tab}` : base;

    (options.open ?? launchBrowser)(url);
    return ok([`opening ${url}`]);
  } catch (error) {
    return asCommandFailure(error);
  }
}
