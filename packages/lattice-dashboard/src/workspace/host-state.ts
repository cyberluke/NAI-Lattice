/**
 * Host-backed durable persistence for dashboard workspace layouts, active
 * preset, layout library, appearance settings, and extension profile.
 *
 * Writes go to `nai-fabric-host` (`%LOCALAPPDATA%\NAI\Lattice\dashboard-state.json`)
 * so customizations survive NAI OS MSIX updates, WebView2 cache resets, runtime
 * upgrades, and switching between NAI OS, BrowserOS, or another browser.
 */

export const WORKSPACE_STATE_URL = '/lattice/api/workspace/state';

export interface HostWorkspaceState {
  schema: number;
  updatedAt: string | null;
  preset?: unknown;
  workspaces?: Record<string, unknown>;
  library?: unknown;
  appearance?: unknown;
  extensionProfile?: unknown;
  timeContext?: unknown;
}

export interface HostWorkspacePatch {
  preset?: 'saigon' | 'markets' | null;
  workspaces?: Record<string, unknown>;
  library?: unknown;
  appearance?: unknown;
  extensionProfile?: unknown;
  timeContext?: unknown;
}

let cachedBootPromise: Promise<HostWorkspaceState | null> | null = null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function canUseHostHttp(fetchImpl?: typeof fetch): boolean {
  if (fetchImpl !== undefined) return true;
  if (typeof globalThis.fetch !== 'function') return false;
  if (typeof window === 'undefined' || !window.location) return true;
  return window.location.protocol === 'http:' || window.location.protocol === 'https:';
}

export async function fetchHostWorkspaceState(
  fetchImpl?: typeof fetch,
): Promise<HostWorkspaceState | null> {
  if (!canUseHostHttp(fetchImpl)) return null;
  const doFetch = fetchImpl ?? globalThis.fetch.bind(globalThis);
  try {
    const response = await doFetch(WORKSPACE_STATE_URL, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      credentials: 'same-origin',
    });
    if (!response.ok) return null;
    const parsed: unknown = await response.json();
    if (!isRecord(parsed)) return null;
    const workspaces = isRecord(parsed['workspaces'])
      ? (parsed['workspaces'] as Record<string, unknown>)
      : {};
    return {
      schema: typeof parsed['schema'] === 'number' ? parsed['schema'] : 1,
      updatedAt: typeof parsed['updatedAt'] === 'string' ? parsed['updatedAt'] : null,
      ...(parsed['preset'] !== undefined ? { preset: parsed['preset'] } : {}),
      workspaces,
      ...(parsed['library'] !== undefined ? { library: parsed['library'] } : {}),
      ...(parsed['appearance'] !== undefined ? { appearance: parsed['appearance'] } : {}),
      ...(parsed['extensionProfile'] !== undefined
        ? { extensionProfile: parsed['extensionProfile'] }
        : {}),
      ...(parsed['timeContext'] !== undefined ? { timeContext: parsed['timeContext'] } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Shared boot-time fetch so `App.vue` and `WorkspaceDock.vue` coalesce onto one
 * GET `/lattice/api/workspace/state` request per page load.
 */
export function getBootHostWorkspaceState(): Promise<HostWorkspaceState | null> {
  if (cachedBootPromise === null) {
    cachedBootPromise = fetchHostWorkspaceState();
  }
  return cachedBootPromise;
}

export function resetBootHostWorkspaceStateCacheForTests(): void {
  cachedBootPromise = null;
}

export async function pushHostWorkspaceState(
  patch: HostWorkspacePatch,
  options: { keepalive?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<boolean> {
  if (!canUseHostHttp(options.fetchImpl)) return false;
  const doFetch = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  try {
    const response = await doFetch(WORKSPACE_STATE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(patch),
      credentials: 'same-origin',
      keepalive: options.keepalive === true,
    });
    return response.ok;
  } catch {
    return false;
  }
}
