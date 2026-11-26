/**
 * Identity and URL binding for the approved FDC3 web-application profile.
 *
 * This is deliberately stricter than a display-only iframe:
 *
 *   approved directory record (appId)
 *   + exact recorded origin
 *   + identity/actual URL inside the approved app's path
 *   + the actual source window registered for the instance
 *   + the instance id and connection generation
 *
 * A sandboxed frame with an opaque `null` origin is rejected: it cannot prove
 * which directory application it is. No claim in a postMessage payload is
 * trusted over `event.origin` and `event.source`.
 */

import type {
  WebConnectionProtocol1HelloPayload,
  WebConnectionProtocol4ValidateAppIdentityPayload,
} from '@finos/fdc3-schema/dist/generated/api/BrowserTypes.js';
import { normalizeAppIdentifier } from '../metadata';
import { validateRemoteAppUrl } from '../remote-url';

export interface ApprovedFdc3App {
  appId: string;
  title: string;
  url: string;
  origin: string;
  instanceId: string;
}

export function newFdc3InstanceId(): string {
  const cryptoApi = globalThis.crypto as Crypto | undefined;
  if (cryptoApi !== undefined && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  return `fdc3-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`;
}

export type IdentityFailureClass =
  | 'invalid_descriptor'
  | 'origin_not_approved'
  | 'opaque_origin'
  | 'source_window_mismatch'
  | 'url_identity_mismatch'
  | 'stale_instance'
  | 'unsupported_fdc3_version'
  | 'invalid_handshake'
  | 'duplicate_instance';

export interface IdentityFailure {
  ok: false;
  failureClass: IdentityFailureClass;
  error: string;
}

export interface IdentitySuccess {
  ok: true;
  actualUrl: URL;
  identityUrl: URL;
  fdc3Version: string;
}

function parseUrl(value: unknown): URL | null {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 2048) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

function pathWithin(base: URL, candidate: URL): boolean {
  if (base.origin !== candidate.origin) return false;
  const basePath = base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`;
  if (candidate.pathname === base.pathname) return true;
  return candidate.pathname.startsWith(basePath);
}

/**
 * The WCP hello has no appId. The app is identified by the directory record
 * selected by the user and the exact source window; the URL identity must stay
 * inside that record's origin and path.
 */
export function validateHelloIdentity(
  payload: WebConnectionProtocol1HelloPayload | null | undefined,
  approved: ApprovedFdc3App,
  eventOrigin: string,
): IdentitySuccess | IdentityFailure {
  if (eventOrigin === 'null' || eventOrigin.length === 0) {
    return { ok: false, failureClass: 'opaque_origin', error: 'opaque document origin is not an identity' };
  }
  const declared = validateRemoteAppUrl(approved.url);
  if (!declared.ok || declared.origin !== approved.origin) {
    return { ok: false, failureClass: 'invalid_descriptor', error: 'approved record URL/origin is invalid' };
  }
  if (eventOrigin !== approved.origin) {
    return {
      ok: false,
      failureClass: 'origin_not_approved',
      error: `message origin ${eventOrigin} is not the approved origin ${approved.origin}`,
    };
  }
  if (payload === null || payload === undefined) {
    return { ok: false, failureClass: 'invalid_handshake', error: 'WCP1Hello payload is missing' };
  }
  const actualUrl = parseUrl(payload.actualUrl);
  const identityUrl = parseUrl(payload.identityUrl);
  if (actualUrl === null || identityUrl === null) {
    return { ok: false, failureClass: 'url_identity_mismatch', error: 'actualUrl/identityUrl must be absolute HTTPS' };
  }
  if (actualUrl.origin !== eventOrigin || identityUrl.origin !== eventOrigin) {
    return {
      ok: false,
      failureClass: 'url_identity_mismatch',
      error: 'actualUrl/identityUrl origin does not match the message origin',
    };
  }
  if (!pathWithin(declared.url, identityUrl) || !pathWithin(declared.url, actualUrl)) {
    return {
      ok: false,
      failureClass: 'url_identity_mismatch',
      error: 'URL identity is outside the approved application path',
    };
  }
  const version = parseFdc3Version(payload.fdc3Version);
  if (version === null) {
    return { ok: false, failureClass: 'unsupported_fdc3_version', error: 'unsupported fdc3Version' };
  }
  return { ok: true, actualUrl, identityUrl, fdc3Version: payload.fdc3Version };
}

export function validateValidateIdentity(
  payload: WebConnectionProtocol4ValidateAppIdentityPayload | null | undefined,
  approved: ApprovedFdc3App,
  eventOrigin: string,
): IdentitySuccess | IdentityFailure {
  const hello = payload === null || payload === undefined
    ? null
    : { actualUrl: payload.actualUrl, identityUrl: payload.identityUrl, fdc3Version: '3.0' };
  const base = validateHelloIdentity(hello, approved, eventOrigin);
  if (!base.ok) return base;
  if (payload?.instanceId !== undefined && payload.instanceId !== approved.instanceId) {
    return { ok: false, failureClass: 'stale_instance', error: 'requested instanceId is not this approved instance' };
  }
  if (payload?.instanceUuid !== undefined && payload.instanceUuid !== approved.instanceId) {
    return { ok: false, failureClass: 'stale_instance', error: 'instanceUuid is stale or belongs to another instance' };
  }
  return base;
}

export function parseFdc3Version(value: unknown): { major: number; minor: number } | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{1,2})\.(\d{1,2})(?:\.\d+)?$/.exec(value.trim());
  if (match === null) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (!Number.isInteger(major) || !Number.isInteger(minor)) return null;
  if (major < 2 || major > 3) return null;
  if (major === 2 && minor < 2) return null;
  return { major, minor };
}

/**
 * Validates a persisted approved-app descriptor before it may become a frame.
 * Host policy (origin allowlist/CSP) is an additional gate in the gateway.
 */
export function isApprovedFdc3App(value: unknown): value is ApprovedFdc3App {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  const identifier = normalizeAppIdentifier({ appId: raw['appId'] });
  if (identifier === null) return false;
  const title = raw['title'];
  const instanceId = raw['instanceId'];
  const url = validateRemoteAppUrl(raw['url']);
  if (typeof title !== 'string' || title.trim().length === 0 || title.length > 200) return false;
  if (
    typeof instanceId !== 'string' ||
    instanceId.length === 0 ||
    instanceId.length > 200 ||
    !/^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/.test(instanceId)
  ) {
    return false;
  }
  if (!url.ok || raw['origin'] !== url.origin) return false;
  return true;
}
