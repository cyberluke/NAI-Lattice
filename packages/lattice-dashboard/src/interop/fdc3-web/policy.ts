/**
 * Host interoperability policy.
 *
 * The fabric host owns two things that must agree:
 *
 *   - the same-origin FINOS directory endpoint (`directoryUrl`);
 *   - the explicit approved-origin list used for `frame-src` and the approved
 *     FDC3 web-application profile.
 *
 * The dashboard never derives an approved origin from a directory record. If
 * the policy endpoint is unavailable, FDC3 application launch is disabled and
 * the directory remains discovery-only. That is a deliberate fail-closed state.
 */

import { validateRemoteAppUrl } from '../remote-url';

export const INTEROP_POLICY_SCHEMA = 'nai.interop.policy.v1';
export const INTEROP_POLICY_URL = '/lattice/api/interop/policy';
export const INTEROP_DIRECTORY_PATH = '/lattice/api/interop/directory';
export const INTEROP_PREVIEW_PATH = '/lattice/api/interop/preview';
export const INTEROP_FDC3_VERSION = '3.0.0';

export interface InteropHostPolicy {
  schema: typeof INTEROP_POLICY_SCHEMA;
  provider: string;
  providerVersion: string;
  fdc3Version: string;
  directoryUrl: string;
  /**
   * Same-origin host document that frames one directory app with an exact
   * origin CSP. It is not a proxy and gives the app no FDC3 messaging.
   * Absent on older hosts, which remain discovery-only for unapproved origins.
   */
  previewUrl: string | null;
  /** Origins allowed to host an approved, interoperable FDC3 application. */
  approvedOrigins: string[];
  /** Origins allowed in the document frame-src directive. */
  frameOrigins: string[];
  /**
   * Host-level capability policy. False means remote application embedding is
   * disabled at the host, CSP and preview-route boundaries even if the FINOS
   * directory remains discoverable. The local dashboard and built-in modules
   * remain active. Missing on older hosts (treated as enabled).
   */
  remoteApplicationsEnabled: boolean;
  available: boolean;
  reason: string | null;
}

export const EMPTY_INTEROP_POLICY: InteropHostPolicy = {
  schema: INTEROP_POLICY_SCHEMA,
  provider: 'NAI Lattice',
  providerVersion: 'unknown',
  fdc3Version: INTEROP_FDC3_VERSION,
  directoryUrl: INTEROP_DIRECTORY_PATH,
  previewUrl: null,
  approvedOrigins: [],
  frameOrigins: [],
  remoteApplicationsEnabled: false,
  available: false,
  reason: 'host interop policy is unavailable',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

type PreviewUrlResult = { ok: true; value: string | null } | { ok: false };

function readPreviewUrl(raw: unknown): PreviewUrlResult {
  // Missing means the host predates the sandboxed preview route. A present but
  // malformed value is a policy error, not a silent downgrade.
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== 'string' || raw.length > 200 || raw !== INTEROP_PREVIEW_PATH) {
    return { ok: false };
  }
  return { ok: true, value: raw };
}

function readOrigins(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length > 32) return null;
  const origins = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== 'string' || entry === '*') return null;
    const checked = validateRemoteAppUrl(entry);
    if (!checked.ok) return null;
    if (checked.url.pathname !== '/' || checked.url.search.length > 0 || checked.url.hash.length > 0) {
      return null;
    }
    // An origin list must contain origins, not paths.
    if (entry.replace(/\/$/, '') !== checked.origin) return null;
    origins.add(checked.origin);
  }
  return [...origins];
}

export function normalizeInteropPolicy(raw: unknown): InteropHostPolicy | null {
  if (!isRecord(raw) || raw['schema'] !== INTEROP_POLICY_SCHEMA) return null;
  const directoryUrl = raw['directoryUrl'];
  if (directoryUrl !== INTEROP_DIRECTORY_PATH) return null;
  const approvedOrigins = readOrigins(raw['approvedOrigins']);
  const frameOrigins = readOrigins(raw['frameOrigins']);
  if (approvedOrigins === null || frameOrigins === null) return null;
  const preview = readPreviewUrl(raw['previewUrl']);
  if (!preview.ok) return null;
  const remoteRaw = raw['remoteApplicationsEnabled'];
  const remoteApplicationsEnabled = remoteRaw === undefined ? true : remoteRaw;
  if (typeof remoteApplicationsEnabled !== 'boolean') return null;
  if (
    !remoteApplicationsEnabled &&
    (preview.value !== null || approvedOrigins.length > 0 || frameOrigins.length > 0)
  ) {
    return null;
  }
  const frameSet = new Set(frameOrigins);
  if (!approvedOrigins.every((origin) => frameSet.has(origin))) return null;
  const fdc3Version =
    typeof raw['fdc3Version'] === 'string' && raw['fdc3Version'].length <= 20
      ? raw['fdc3Version']
      : INTEROP_FDC3_VERSION;
  return {
    schema: INTEROP_POLICY_SCHEMA,
    provider: typeof raw['provider'] === 'string' ? raw['provider'].slice(0, 120) : 'NAI Lattice',
    providerVersion:
      typeof raw['providerVersion'] === 'string'
        ? raw['providerVersion'].slice(0, 80)
        : 'unknown',
    fdc3Version,
    directoryUrl,
    previewUrl: preview.value,
    approvedOrigins,
    frameOrigins,
    remoteApplicationsEnabled,
    available: true,
    reason: null,
  };
}

export class InteropPolicyClient {
  private readonly url: string;
  private readonly fetchImpl: typeof fetch | null;
  private cached: InteropHostPolicy | null = null;

  constructor(options: { url?: string; fetchImpl?: typeof fetch | null } = {}) {
    this.url = options.url ?? INTEROP_POLICY_URL;
    this.fetchImpl =
      options.fetchImpl !== undefined
        ? options.fetchImpl
        : typeof globalThis.fetch === 'function'
          ? globalThis.fetch.bind(globalThis)
          : null;
  }

  cachedPolicy(): InteropHostPolicy | null {
    return this.cached;
  }

  async load(force = false): Promise<InteropHostPolicy> {
    if (!force && this.cached !== null) return this.cached;
    if (this.fetchImpl === null) {
      this.cached = { ...EMPTY_INTEROP_POLICY, reason: 'fetch is unavailable' };
      return this.cached;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    try {
      const response = await this.fetchImpl(this.url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        credentials: 'same-origin',
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload: unknown = await response.json();
      const normalized = normalizeInteropPolicy(payload);
      if (normalized === null) throw new Error('invalid host interop policy');
      this.cached = normalized;
      return normalized;
    } catch (error) {
      this.cached = {
        ...EMPTY_INTEROP_POLICY,
        reason: error instanceof Error ? error.message : 'host interop policy is unavailable',
      };
      return this.cached;
    } finally {
      clearTimeout(timer);
    }
  }
}

export function isOriginApproved(policy: InteropHostPolicy, origin: string): boolean {
  return (
    policy.available &&
    policy.remoteApplicationsEnabled &&
    policy.approvedOrigins.includes(origin)
  );
}

export function isOriginFrameable(policy: InteropHostPolicy, origin: string): boolean {
  return (
    policy.available &&
    policy.remoteApplicationsEnabled &&
    policy.frameOrigins.includes(origin)
  );
}

/**
 * True when the host serves the sandboxed preview document. Any valid directory
 * record may then be shown display-only, even when its origin is not in the
 * document `frame-src` allowlist.
 */
export function hostPreviewAvailable(policy: InteropHostPolicy): boolean {
  return (
    policy.available &&
    policy.remoteApplicationsEnabled &&
    policy.previewUrl !== null
  );
}
