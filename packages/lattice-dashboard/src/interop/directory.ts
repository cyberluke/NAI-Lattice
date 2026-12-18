/**
 * FINOS FDC3 App Directory client.
 *
 * Source: https://directory.fdc3.finos.org/v2/apps (FDC3 2.x App Directory
 * schema, served by GitHub Pages with `Access-Control-Allow-Origin: *`).
 *
 * The client is intentionally read-only and strict:
 *
 * - it normalises records but never trusts a record's origin or launchability;
 * - it distinguishes a remote web app from a signed local `nai.module.v1`
 *   extension (remote records are never inserted into the local module catalog);
 * - it surfaces Sail-specific `hostManifests.sail.injectApi` declarations
 *   instead of silently accepting them;
 * - it caches one bounded snapshot for offline display and labels it `cached`.
 *
 * A remote record is a directory listing, not an authorization. The user still
 * has to launch it explicitly, and the sandbox policy is applied by the shell.
 */

import { isSafeRemoteAppUrl, validateRemoteAppUrl } from './remote-url';

export const FINOS_DIRECTORY_URL = 'https://directory.fdc3.finos.org/v2/apps';
export const FINOS_DIRECTORY_ORIGIN = 'https://directory.fdc3.finos.org';

const MAX_APPS = 200;
const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_WARNINGS = 20;

const INTENT_RE = /^[A-Z][A-Za-z0-9]*$/;
const CONTEXT_RE = /^[A-Za-z][A-Za-z0-9.-]*$/;

/**
 * Directory records that need a stable, human-readable compatibility note.
 * These describe the declaration, not a live reachability or runtime result.
 */
export const DIRECTORY_NOTES: Record<string, string> = {
  'fdc3-workbench':
    'Bundle calls standard getAgent(); the directory declares Sail injectApi 1.2. Lattice does not inject Sail.',
};

/** A Sail declaration is a risk to surface, not an API Lattice emulates. */
export function sailInjectNote(injectApi: string | null): string | null {
  if (injectApi === null) return null;
  return `Declares Sail injectApi ${injectApi}; Lattice does not inject it. FDC3 needs standard getAgent().`;
}

export type RemoteAppCompatibility = 'sail-injected' | 'unverified';

export interface FinosRemoteIntent {
  intent: string;
  displayName: string | null;
  contexts: string[];
}

export interface FinosRemoteApp {
  /** Remote web content; never a signed local extension identity. */
  kind: 'remote';
  /** Directory record identity; not a signed local extension identity. */
  appId: string;
  title: string;
  description: string;
  version: string;
  publisher: string;
  type: string;
  url: string;
  origin: string;
  iconUrl: string | null;
  intents: FinosRemoteIntent[];
  contexts: string[];
  /** `hostManifests.sail.injectApi` when the record asks Sail to inject an API. */
  sailInjectApi: string | null;
  compatibility: RemoteAppCompatibility;
  /** Optional FDC3 3.0 app-directory version; preserved, never invented. */
  fdc3Version: string | null;
  /** True only when the URL passed the remote URL policy and the type is web. */
  available: boolean;
  unavailableReason: string | null;
  note: string | null;
}

export interface FinosDirectorySnapshot {
  apps: FinosRemoteApp[];
  /** Backward-compatible alias of `revalidatedAt`. */
  fetchedAt: string;
  /** When this host last successfully revalidated the directory snapshot. */
  revalidatedAt: string;
  /** Upstream content timestamp (`Last-Modified`), when the host exposes it. */
  contentUpdatedAt: string | null;
  source: 'live' | 'cached';
  warnings: string[];
  total: number;
}

export class FinosDirectoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FinosDirectoryError';
  }
}

export interface FinosDirectoryOptions {
  url?: string;
  /** Dev/plain-browser fallback only; production uses the host directory endpoint. */
  fallbackUrl?: string;
  fetchImpl?: typeof fetch | null;
  timeoutMs?: number;
  cacheTtlMs?: number;
  now?: () => Date;
  dashboardOrigin?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown, maxLength = 400): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function readSailInjectApi(raw: Record<string, unknown>): string | null {
  const hostManifests = raw['hostManifests'];
  if (!isRecord(hostManifests)) return null;
  const sail = hostManifests['sail'];
  if (!isRecord(sail)) return null;
  const injectApi = sail['injectApi'];
  if (typeof injectApi === 'string') return injectApi.trim().slice(0, 40);
  if (typeof injectApi === 'number' && Number.isFinite(injectApi)) return String(injectApi);
  return null;
}

function readIntents(raw: Record<string, unknown>): FinosRemoteIntent[] {
  const interop = raw['interop'];
  if (!isRecord(interop)) return [];
  const intents = interop['intents'];
  if (!isRecord(intents)) return [];
  const result: FinosRemoteIntent[] = [];
  const seen = new Set<string>();
  for (const section of ['listensFor', 'raises'] as const) {
    const group = intents[section];
    if (!isRecord(group)) continue;
    for (const [intent, value] of Object.entries(group)) {
      if (!INTENT_RE.test(intent) || intent.length > 80 || seen.has(intent)) continue;
      seen.add(intent);
      const meta = isRecord(value) ? value : {};
      const displayName = text(meta['displayName'], 120) || null;
      const rawContexts = meta['contexts'];
      const contexts = Array.isArray(rawContexts)
        ? rawContexts.filter(
            (entry): entry is string =>
              typeof entry === 'string' && CONTEXT_RE.test(entry) && entry.length <= 120,
          )
        : [];
      result.push({ intent, displayName, contexts: [...new Set(contexts)] });
    }
  }
  return result.sort((left, right) => left.intent.localeCompare(right.intent));
}

function readContexts(raw: Record<string, unknown>): string[] {
  const interop = raw['interop'];
  if (!isRecord(interop)) return [];
  const contexts = interop['contexts'];
  if (!Array.isArray(contexts)) return [];
  const types = contexts
    .map((entry) => (isRecord(entry) ? entry['type'] : entry))
    .filter((entry): entry is string => typeof entry === 'string' && CONTEXT_RE.test(entry));
  return [...new Set(types)].slice(0, 40);
}

/**
 * Normalises one FINOS App Directory record. Exported for tests and for
 * embedding hosts that obtain the directory through a native proxy.
 */
export function normalizeDirectoryApp(
  raw: unknown,
  options: { dashboardOrigin?: string } = {},
): FinosRemoteApp | null {
  if (!isRecord(raw)) return null;
  const appId = text(raw['appId'], 200);
  if (appId.length === 0 || !/^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/.test(appId)) return null;
  const title = text(raw['title'], 200) || text(raw['name'], 200) || appId;
  const description = text(raw['description'], 800);
  const version = text(raw['version'], 80);
  const publisherRaw = raw['publisher'];
  const publisher = isRecord(publisherRaw)
    ? text(publisherRaw['name'], 200)
    : text(publisherRaw, 200);
  const type = text(raw['type'], 40) || 'web';
  const details = raw['details'];
  const rawUrl = isRecord(details) ? text(details['url'], 2048) : '';
  const iconRaw = Array.isArray(raw['icons']) && isRecord(raw['icons'][0])
    ? text((raw['icons'][0] as Record<string, unknown>)['src'], 2048)
    : '';

  const intents = readIntents(raw);
  const contexts = readContexts(raw);
  const sailInjectApi = readSailInjectApi(raw);
  const compatibility: RemoteAppCompatibility = sailInjectApi === null ? 'unverified' : 'sail-injected';
  const fdc3Version = text(raw['fdc3Version'], 80) || null;
  const note = DIRECTORY_NOTES[appId] ?? sailInjectNote(sailInjectApi);

  let available = false;
  let unavailableReason: string | null = null;
  let origin = '';
  if (type !== 'web') {
    unavailableReason = `application type "${type}" is not launched as a web app in this scope`;
  } else if (rawUrl.length === 0) {
    unavailableReason = 'directory record has no web URL';
  } else {
    const checked = validateRemoteAppUrl(rawUrl, options);
    if (!checked.ok) {
      unavailableReason = checked.error;
    } else {
      available = true;
      origin = checked.origin;
    }
  }

  return {
    kind: 'remote',
    appId,
    title,
    description,
    version,
    publisher,
    type,
    url: rawUrl,
    origin,
    iconUrl: iconRaw.length > 0 ? iconRaw : null,
    intents,
    contexts,
    sailInjectApi,
    compatibility,
    fdc3Version,
    available,
    unavailableReason,
    note,
  };
}

/**
 * Reads the FINOS directory payload. `applications` is the FDC3 2.x field;
 * a bare array is accepted as a tolerant fallback but warned about.
 */
export function normalizeDirectoryPayload(
  payload: unknown,
  options: { dashboardOrigin?: string } = {},
): { apps: FinosRemoteApp[]; warnings: string[] } {
  let records: unknown[];
  const warnings: string[] = [];
  if (isRecord(payload) && Array.isArray(payload['applications'])) {
    records = payload['applications'];
  } else if (Array.isArray(payload)) {
    records = payload;
    warnings.push('directory returned a bare array; expected an applications object');
  } else if (isRecord(payload) && Array.isArray(payload['apps'])) {
    records = payload['apps'];
    warnings.push('directory returned an apps array; expected applications');
  } else {
    throw new FinosDirectoryError('directory payload is not an FDC3 application list');
  }
  if (records.length > MAX_APPS) {
    warnings.push(`directory returned ${records.length} records; only the first ${MAX_APPS} are used`);
    records = records.slice(0, MAX_APPS);
  }
  const apps: FinosRemoteApp[] = [];
  const seen = new Set<string>();
  let rejected = 0;
  for (const record of records) {
    const app = normalizeDirectoryApp(record, options);
    if (app === null) {
      rejected += 1;
      continue;
    }
    if (seen.has(app.appId)) {
      rejected += 1;
      continue;
    }
    seen.add(app.appId);
    apps.push(app);
  }
  if (rejected > 0) warnings.push(`${rejected} directory record(s) were rejected as invalid or duplicate`);
  return { apps, warnings: warnings.slice(0, MAX_WARNINGS) };
}

export class FinosDirectoryClient {
  private readonly url: string;
  private readonly fallbackUrl: string | null;
  private readonly fetchImpl: typeof fetch | null;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly now: () => Date;
  private readonly dashboardOrigin: string | undefined;
  private cached: FinosDirectorySnapshot | null = null;
  private cachedAtMs = 0;

  constructor(options: FinosDirectoryOptions = {}) {
    this.url = options.url ?? FINOS_DIRECTORY_URL;
    this.fallbackUrl =
      options.fallbackUrl !== undefined && options.fallbackUrl !== options.url
        ? options.fallbackUrl
        : null;
    this.fetchImpl =
      options.fetchImpl !== undefined
        ? options.fetchImpl
        : typeof globalThis.fetch === 'function'
          ? globalThis.fetch.bind(globalThis)
          : null;
    this.timeoutMs = Math.max(500, options.timeoutMs ?? 8_000);
    this.cacheTtlMs = Math.max(0, options.cacheTtlMs ?? CACHE_TTL_MS);
    this.now = options.now ?? (() => new Date());
    this.dashboardOrigin = options.dashboardOrigin;
  }

  cachedSnapshot(): FinosDirectorySnapshot | null {
    return this.cached === null
      ? null
      : { ...this.cached, apps: this.cached.apps.map((app) => ({ ...app })) };
  }

  async load(force = false): Promise<FinosDirectorySnapshot> {
    const nowMs = this.now().getTime();
    if (
      !force &&
      this.cached !== null &&
      nowMs - this.cachedAtMs <= this.cacheTtlMs
    ) {
      return { ...this.cached, source: 'cached' };
    }
    if (this.fetchImpl === null) {
      throw new FinosDirectoryError('fetch is unavailable in this runtime');
    }
    const urls = [
      this.url,
      ...(this.fallbackUrl !== null && this.fallbackUrl !== this.url ? [this.fallbackUrl] : []),
    ];
    let lastError: unknown = null;
    for (const url of urls) {
      try {
        const snapshot = await this.fetchSnapshot(url, nowMs, force);
        if (url !== this.url) {
          snapshot.warnings = [
            'host directory endpoint unavailable; used the direct FINOS fallback',
            ...snapshot.warnings,
          ].slice(0, MAX_WARNINGS);
        }
        return snapshot;
      } catch (error) {
        lastError = error;
      }
    }
    if (this.cached !== null) {
      return {
        ...this.cached,
        source: 'cached',
        warnings: [
          lastError instanceof Error ? lastError.message : 'directory request failed',
          ...this.cached.warnings,
        ].slice(0, MAX_WARNINGS),
      };
    }
    throw lastError instanceof FinosDirectoryError
      ? lastError
      : new FinosDirectoryError(
          lastError instanceof Error ? lastError.message : 'directory request failed',
        );
  }

  private async fetchSnapshot(
    url: string,
    nowMs: number,
    force: boolean,
  ): Promise<FinosDirectorySnapshot> {
    if (this.fetchImpl === null) throw new FinosDirectoryError('fetch is unavailable in this runtime');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const sameOrigin = url.startsWith('/');
    try {
      const requestUrl =
        force && url.startsWith('/')
          ? `${url}${url.includes('?') ? '&' : '?'}refresh=1`
          : url;
      const response = await this.fetchImpl(requestUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        credentials: sameOrigin ? 'same-origin' : 'omit',
        mode: sameOrigin ? 'same-origin' : 'cors',
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new FinosDirectoryError(`directory request failed: HTTP ${response.status}`);
      }
      const payload: unknown = await response.json();
      const normalized = normalizeDirectoryPayload(payload, {
        ...(this.dashboardOrigin !== undefined ? { dashboardOrigin: this.dashboardOrigin } : {}),
      });
      const hostSource = response.headers?.get('X-NAI-Interop-Source') ?? null;
      const hostWarning = response.headers?.get('X-NAI-Interop-Warning') ?? null;
      const hostFetchedAt = response.headers?.get('X-NAI-Interop-Fetched-At') ?? null;
      const hostContentLastModified =
        response.headers?.get('X-NAI-Interop-Content-Last-Modified') ?? null;
      const parsedHostFetchedAt =
        hostFetchedAt === null
          ? Number.NaN
          : /^\d+$/.test(hostFetchedAt.trim())
            ? Number(hostFetchedAt)
            : Date.parse(hostFetchedAt);
      const parsedContentUpdatedAt =
        hostContentLastModified === null ? Number.NaN : Date.parse(hostContentLastModified);
      const source: FinosDirectorySnapshot['source'] =
        hostSource === 'cached' ? 'cached' : 'live';
      const warnings = [...normalized.warnings];
      if (hostWarning !== null && hostWarning.length > 0) {
        warnings.unshift(hostWarning.slice(0, 400));
      } else if (source === 'cached') {
        warnings.unshift('host served the last validated cached directory');
      }
      const revalidatedAt = Number.isFinite(parsedHostFetchedAt)
        ? new Date(parsedHostFetchedAt).toISOString()
        : this.now().toISOString();
      const snapshot: FinosDirectorySnapshot = {
        apps: normalized.apps,
        fetchedAt: revalidatedAt,
        revalidatedAt,
        contentUpdatedAt: Number.isFinite(parsedContentUpdatedAt)
          ? new Date(parsedContentUpdatedAt).toISOString()
          : null,
        source,
        warnings: warnings.slice(0, MAX_WARNINGS),
        total: normalized.apps.length,
      };
      this.cached = snapshot;
      this.cachedAtMs = nowMs;
      return { ...snapshot, apps: snapshot.apps.map((app) => ({ ...app })) };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** True only for a valid remote-app URL, exported for the workspace schema. */
export function isRemoteAppUrl(raw: unknown): boolean {
  return isSafeRemoteAppUrl(raw);
}

/** A stable, non-network visual key for an app without loading a remote icon. */
export function remoteAppInitials(title: string): string {
  const words = title
    .split(/\s+/)
    .map((word) => word.trim())
    .filter((word) => word.length > 0);
  if (words.length === 0) return '?';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return `${words[0][0] ?? ''}${words[1][0] ?? ''}`.toUpperCase();
}

