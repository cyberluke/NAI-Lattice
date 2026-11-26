/**
 * Remote FDC3 web-app URL policy.
 *
 * A FINOS directory record is third-party data. Before the dashboard launches
 * one in a frame, the URL must be:
 *
 * - absolute HTTPS (no http/file/blob/data/javascript);
 * - free of embedded credentials;
 * - not the dashboard's own origin (a remote app must never be same-origin);
 * - not a loopback / private / link-local / `.local` host (the dashboard must
 *   not become a browser for local services on behalf of a remote directory).
 *
 * The policy is enforced both when normalising the directory and when
 * validating a persisted remote-app panel.
 */

export interface RemoteUrlOptions {
  /** The dashboard origin; matching it is rejected. */
  dashboardOrigin?: string;
}

export type RemoteUrlResult =
  | { ok: true; url: URL; origin: string }
  | { ok: false; error: string };

const MAX_URL_LENGTH = 2048;

function isPrivateIpv4(hostname: string): boolean {
  const parts = hostname.split('.');
  if (parts.length !== 4) return false;
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN));
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return false;
  const [a, b] = octets as [number, number, number, number];
  if (a === 0) return true;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIpv6(hostname: string): boolean {
  const host = hostname.replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
  if (host === '::' || host === '::1') return true;
  if (host.startsWith('fc') || host.startsWith('fd')) return true; // fc00::/7
  if (host.startsWith('fe8') || host.startsWith('fe9') || host.startsWith('fea') || host.startsWith('feb')) {
    return true; // fe80::/10
  }
  if (host.startsWith('::ffff:')) {
    const mapped = host.slice('::ffff:'.length);
    return isPrivateIpv4(mapped);
  }
  return false;
}

function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.local')) return true;
  if (host.includes(':')) return isPrivateIpv6(host);
  return isPrivateIpv4(host);
}

export function validateRemoteAppUrl(raw: unknown, options: RemoteUrlOptions = {}): RemoteUrlResult {
  if (typeof raw !== 'string') return { ok: false, error: 'remote app URL must be a string' };
  const value = raw.trim();
  if (value.length === 0) return { ok: false, error: 'remote app URL is empty' };
  if (value.length > MAX_URL_LENGTH) {
    return { ok: false, error: `remote app URL exceeds ${MAX_URL_LENGTH} characters` };
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, error: 'remote app URL is not absolute' };
  }
  if (url.protocol !== 'https:') {
    return { ok: false, error: 'remote app URL must use https' };
  }
  if (url.username.length > 0 || url.password.length > 0) {
    return { ok: false, error: 'remote app URL must not embed credentials' };
  }
  if (url.hostname.length === 0) return { ok: false, error: 'remote app URL has no host' };
  if (isPrivateHost(url.hostname)) {
    return { ok: false, error: 'remote app URL must not target a loopback or private host' };
  }
  const origin = url.origin;
  if (options.dashboardOrigin !== undefined && options.dashboardOrigin.length > 0) {
    if (origin === options.dashboardOrigin) {
      return { ok: false, error: 'remote app URL must not be the dashboard origin' };
    }
  }
  return { ok: true, url, origin };
}

export function isSafeRemoteAppUrl(raw: unknown, options: RemoteUrlOptions = {}): boolean {
  return validateRemoteAppUrl(raw, options).ok;
}

/** Best-effort current dashboard origin; empty outside a browser. */
export function currentDashboardOrigin(): string {
  try {
    if (typeof window !== 'undefined' && typeof window.location?.origin === 'string') {
      return window.location.origin;
    }
  } catch {
    // A sandboxed/test environment may deny location access.
  }
  return '';
}
