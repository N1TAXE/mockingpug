'use client';

import { useState } from 'react';
import type { OneShotOverrideEntry, RequestLogEntry, StoreSnapshot } from '../query/index.js';
import { buildCurlCommand } from '../shared/curl.js';
import { copyToClipboard } from '../shared/clipboard.js';
import { DevtoolsPanel } from '../shared/devtoolsUI.js';
import { DEVTOOLS_SEGMENT } from './devtoolsPath.js';

// Re-exported here (not from `mockingpug/next`) because it's meant to be
// called from client-side code: importing it from the server entry would
// drag that entry's Node-touching module graph (`getMockContext()`'s
// `node:fs` watcher) into a client component's bundle. See `next/README.md`.
export {
  getLiveToggleCookie,
  setLiveToggleCookie,
  DEFAULT_LIVE_TOGGLE_COOKIE,
  type SetLiveToggleCookieOptions,
} from './liveToggleClient.js';

export interface MockDevtoolsProps {
  /** Must match `mock.config.js`'s `baseUrl`. Defaults to `/api`, same as the transport itself. */
  baseUrl?: string;
}

interface Snapshot {
  entities: Record<string, number>;
  runtime: { delay: number; errorRate: number };
  docsEnabled: boolean;
  requestBypassAvailable: boolean;
}

/** The response body, or a thrown error carrying the server's own message. */
async function readJson<T>(res: Response): Promise<T> {
  if (res.ok === false) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new Error(body?.error?.message ?? `request failed (${res.status})`);
  }
  return (await res.json()) as T;
}

/**
 * `<MockDevtools>` for the Next.js Route Handler transport: same floating
 * panel as `mockingpug/react`'s, but talks to the devtools sub-API under
 * `{baseUrl}/__mockingpug/*` over `fetch()` instead of a React context,
 * since a Route Handler runs server-side and there's no client-side store
 * to read directly.
 *
 * No "mock network" toggle and no per-entity bypass here, both are
 * React/MSW-specific concepts that don't apply to a Route Handler, which
 * *is* the real server (see `next/README.md`). Use the `rewrites()` recipe
 * there to route a specific path around the mock entirely. Per-request
 * bypass is the one exception — it works here too (forwarding to
 * `mock.config.js`'s `target`), shown only once `target` is configured
 * (`snapshot.requestBypassAvailable`, reported by the server).
 */
export function MockDevtools({ baseUrl = '/api' }: MockDevtoolsProps = {}) {
  const apiBase = `${baseUrl}/${DEVTOOLS_SEGMENT}`;
  const [snapshot, setSnapshot] = useState<Snapshot>({
    entities: {},
    runtime: { delay: 0, errorRate: 0 },
    docsEnabled: true,
    requestBypassAvailable: false,
  });

  async function refresh() {
    const res = await fetch(apiBase);
    setSnapshot((await res.json()) as Snapshot);
  }

  async function fetchRecords(entity: string): Promise<unknown[]> {
    const res = await fetch(`${apiBase}/records/${entity}`);
    const { records } = await readJson<{ records: unknown[] }>(res);
    return records;
  }

  async function resetEntity(entity: string): Promise<unknown[]> {
    const res = await fetch(`${apiBase}/reset/${entity}`, { method: 'POST' });
    const { records } = await readJson<{ records: unknown[] }>(res);
    setSnapshot((prev) => ({ ...prev, entities: { ...prev.entities, [entity]: records.length } }));
    return records;
  }

  async function updateRecord(entity: string, id: string, patch: Record<string, unknown>): Promise<unknown> {
    const res = await fetch(`${apiBase}/records/${entity}/${id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    });
    return readJson<unknown>(res);
  }

  async function updateRuntime(patch: { delay?: number; errorRate?: number }) {
    const res = await fetch(`${apiBase}/runtime`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    });
    const runtime = (await res.json()) as { delay: number; errorRate: number };
    setSnapshot((prev) => ({ ...prev, runtime }));
  }

  async function fetchRequestLog(): Promise<RequestLogEntry[]> {
    const res = await fetch(`${apiBase}/requests`);
    const { requests } = (await res.json()) as { requests: RequestLogEntry[] };
    return requests;
  }

  async function clearRequestLog(): Promise<void> {
    await fetch(`${apiBase}/requests/clear`, { method: 'POST' });
  }

  async function armOneShotOverride(entity: string, patch: OneShotOverrideEntry): Promise<void> {
    await fetch(`${apiBase}/override/${entity}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    });
  }

  async function peekOneShotOverride(entity: string): Promise<OneShotOverrideEntry | undefined> {
    const res = await fetch(`${apiBase}/override/${entity}`);
    const { override } = (await res.json()) as { override: OneShotOverrideEntry };
    return override;
  }

  async function setRequestBypass(method: string, pathname: string, isBypassed: boolean): Promise<void> {
    await fetch(`${apiBase}/requestBypass`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method, pathname, bypassed: isBypassed }),
    });
  }

  async function listRequestBypass(): Promise<string[]> {
    const res = await fetch(`${apiBase}/requestBypass`);
    const { keys } = (await res.json()) as { keys: string[] };
    return keys;
  }

  async function fetchStoreSnapshot(): Promise<StoreSnapshot> {
    const res = await fetch(`${apiBase}/snapshot`);
    const { snapshot: stored } = (await res.json()) as { snapshot: StoreSnapshot };
    return stored;
  }

  async function importStoreSnapshot(stored: StoreSnapshot): Promise<void> {
    const res = await fetch(`${apiBase}/snapshot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(stored),
    });
    const { entities } = await readJson<{ entities: Record<string, number> }>(res);
    setSnapshot((prev) => ({ ...prev, entities }));
  }

  async function copyRecordCurl(entity: string, id: string): Promise<void> {
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    const url = `${origin}${baseUrl}/${entity}/${id}`;
    await copyToClipboard(buildCurlCommand('GET', url));
  }

  function openDocs() {
    window.open(`${apiBase}/docs`, '_blank', 'noopener,noreferrer');
  }

  return (
    <DevtoolsPanel
      title="mockingpug (next)"
      entities={snapshot.entities}
      runtime={snapshot.runtime}
      onRuntimeChange={(patch) => void updateRuntime(patch)}
      onFetchRecords={fetchRecords}
      onResetEntity={resetEntity}
      onUpdateRecord={updateRecord}
      onFetchRequestLog={fetchRequestLog}
      onClearRequestLog={clearRequestLog}
      onArmOneShotOverride={armOneShotOverride}
      onPeekOneShotOverride={peekOneShotOverride}
      onExportSnapshot={fetchStoreSnapshot}
      onImportSnapshot={importStoreSnapshot}
      onCopyRecordCurl={copyRecordCurl}
      onOpenDocs={snapshot.docsEnabled ? openDocs : undefined}
      onOpen={() => void refresh()}
      requestBypass={{
        isAvailable: snapshot.requestBypassAvailable,
        onSet: setRequestBypass,
        onList: listRequestBypass,
      }}
    />
  );
}
