/**
 * FDC3 3.0 metadata helpers.
 *
 * The local Lattice hub is a deliberately bounded subset of a Desktop Agent.
 * These helpers implement the metadata contract that matters for interop:
 *
 * - the delivering agent always produces `source`, `timestamp` and `traceId`;
 * - an app-provided `traceId` is forwarded unchanged;
 * - `signature` / `antiReplay` / `custom` are preserved as opaque, bounded
 *   data, never verified or interpreted here;
 * - the FDC3 workflow `traceId` is kept distinct from a Lattice/W3C trace id
 *   carried inside a context payload.
 *
 * Nothing in this module talks to a network or persists a payload.
 */

import type {
  AntiReplayClaims,
  AppIdentifier,
  AppProvidableContextMetadata,
  Context,
  ContextMetadata,
  DetachedSignature,
} from '../extensions/contracts';

export const MAX_TRACE_ID_LENGTH = 200;
export const MAX_APP_ID_LENGTH = 200;
export const MAX_INSTANCE_ID_LENGTH = 200;
export const MAX_CUSTOM_BYTES = 8 * 1024;
export const MAX_SIGNATURE_BYTES = 8 * 1024;
export const MAX_METADATA_BYTES = 16 * 1024;

const SAFE_APP_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/;
const SAFE_TOKEN = /^[A-Za-z0-9._~+/=-]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function byteLength(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? Number.POSITIVE_INFINITY;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function isSafeText(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLength &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function isSafeToken(value: unknown, maxLength: number): value is string {
  return isSafeText(value, maxLength) && SAFE_TOKEN.test(value);
}

export function normalizeAppIdentifier(raw: unknown): AppIdentifier | null {
  if (!isRecord(raw)) return null;
  const appId = raw['appId'];
  if (
    typeof appId !== 'string' ||
    appId.length === 0 ||
    appId.length > MAX_APP_ID_LENGTH ||
    !SAFE_APP_ID.test(appId)
  ) {
    return null;
  }
  const identifier: AppIdentifier = { appId };
  const instanceId = raw['instanceId'];
  if (instanceId !== undefined) {
    if (
      typeof instanceId !== 'string' ||
      instanceId.length === 0 ||
      instanceId.length > MAX_INSTANCE_ID_LENGTH ||
      !SAFE_APP_ID.test(instanceId)
    ) {
      return null;
    }
    identifier.instanceId = instanceId;
  }
  const desktopAgent = raw['desktopAgent'];
  if (desktopAgent !== undefined) {
    if (typeof desktopAgent !== 'string' || desktopAgent.length > 200 || desktopAgent.length === 0) {
      return null;
    }
    identifier.desktopAgent = desktopAgent;
  }
  return identifier;
}

export function isAppIdentifier(value: unknown): value is AppIdentifier {
  return normalizeAppIdentifier(value) !== null;
}

export function newTraceId(): string {
  const cryptoApi = globalThis.crypto as Crypto | undefined;
  if (cryptoApi !== undefined && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  return `fdc3-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`;
}

function cloneJson(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value)) as unknown;
}

function readSignature(raw: unknown): DetachedSignature | null | string {
  if (raw === undefined) return null;
  if (!isRecord(raw)) return 'signature must be an object';
  const keys = Object.keys(raw);
  if (keys.some((key) => key !== 'protected' && key !== 'signature')) {
    return 'signature contains unsupported fields';
  }
  const protectedHeader = raw['protected'];
  const signature = raw['signature'];
  if (!isSafeToken(protectedHeader, MAX_SIGNATURE_BYTES)) {
    return 'signature.protected is invalid';
  }
  if (!isSafeToken(signature, MAX_SIGNATURE_BYTES)) {
    return 'signature.signature is invalid';
  }
  return { protected: protectedHeader, signature };
}

function readAntiReplay(raw: unknown): AntiReplayClaims | null | string {
  if (raw === undefined) return null;
  if (!isRecord(raw)) return 'antiReplay must be an object';
  const keys = Object.keys(raw);
  if (keys.some((key) => key !== 'iat' && key !== 'exp' && key !== 'jti')) {
    return 'antiReplay contains unsupported fields';
  }
  const iat = raw['iat'];
  const exp = raw['exp'];
  const jti = raw['jti'];
  if (
    typeof iat !== 'number' ||
    !Number.isSafeInteger(iat) ||
    iat < 0 ||
    typeof exp !== 'number' ||
    !Number.isSafeInteger(exp) ||
    exp <= iat
  ) {
    return 'antiReplay timestamps are invalid';
  }
  if (!isSafeText(jti, 200)) return 'antiReplay.jti is invalid';
  return { iat, exp, jti };
}

/**
 * Validates app-provided metadata before it crosses the hub or sandbox
 * boundary. Unknown fields are rejected rather than silently stripped: a
 * caller that sends a field the contract does not understand is a bug.
 */
export function sanitizeAppMetadata(
  raw: unknown,
): { ok: true; metadata: AppProvidableContextMetadata } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, metadata: {} };
  if (!isRecord(raw)) return { ok: false, error: 'metadata must be an object' };
  const allowed = new Set(['traceId', 'signature', 'antiReplay', 'custom']);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) return { ok: false, error: `metadata.${key} is not supported` };
  }

  const metadata: AppProvidableContextMetadata = {};
  const traceId = raw['traceId'];
  if (traceId !== undefined) {
    if (typeof traceId !== 'string') return { ok: false, error: 'metadata.traceId must be a string' };
    const trimmed = traceId.trim();
    if (trimmed.length > 0) {
      if (!isSafeText(trimmed, MAX_TRACE_ID_LENGTH)) {
        return { ok: false, error: 'metadata.traceId is invalid' };
      }
      metadata.traceId = trimmed;
    }
  }

  const signature = readSignature(raw['signature']);
  if (typeof signature === 'string') return { ok: false, error: `metadata.${signature}` };
  const antiReplay = readAntiReplay(raw['antiReplay']);
  if (typeof antiReplay === 'string') return { ok: false, error: `metadata.${antiReplay}` };
  if ((signature === null) !== (antiReplay === null)) {
    return { ok: false, error: 'metadata.signature and metadata.antiReplay must be provided together' };
  }
  if (signature !== null) metadata.signature = signature;
  if (antiReplay !== null) metadata.antiReplay = antiReplay;

  const custom = raw['custom'];
  if (custom !== undefined) {
    if (!isRecord(custom)) return { ok: false, error: 'metadata.custom must be an object' };
    if (byteLength(custom) > MAX_CUSTOM_BYTES) {
      return { ok: false, error: `metadata.custom exceeds ${MAX_CUSTOM_BYTES} bytes` };
    }
    try {
      metadata.custom = cloneJson(custom) as Record<string, unknown>;
    } catch {
      return { ok: false, error: 'metadata.custom must be JSON-serializable' };
    }
  }

  if (byteLength(metadata) > MAX_METADATA_BYTES) {
    return { ok: false, error: `metadata exceeds ${MAX_METADATA_BYTES} bytes` };
  }
  return { ok: true, metadata };
}

/**
 * Builds the delivered FDC3 3.0 metadata. The agent owns `source`, `timestamp`
 * and a guaranteed `traceId`; an app-provided trace id and optional security /
 * custom fields are forwarded unchanged.
 */
export function createContextMetadata(
  source: AppIdentifier,
  provided: AppProvidableContextMetadata | undefined = undefined,
  now: () => Date = () => new Date(),
  traceIdFactory: () => string = newTraceId,
): ContextMetadata {
  const normalizedSource = normalizeAppIdentifier(source);
  if (normalizedSource === null) throw new Error('invalid source AppIdentifier');
  const sanitized = sanitizeAppMetadata(provided);
  if (!sanitized.ok) throw new Error(sanitized.error);
  const extra = sanitized.metadata;
  return {
    source: normalizedSource,
    timestamp: now().toISOString(),
    traceId: extra.traceId ?? traceIdFactory(),
    ...(extra.signature !== undefined ? { signature: extra.signature } : {}),
    ...(extra.antiReplay !== undefined ? { antiReplay: extra.antiReplay } : {}),
    ...(extra.custom !== undefined ? { custom: extra.custom } : {}),
  };
}

function normalizeTimestamp(raw: unknown): string | null {
  if (raw instanceof Date) {
    return Number.isFinite(raw.getTime()) ? raw.toISOString() : null;
  }
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }
  return null;
}

/**
 * Normalises metadata received from an external Desktop Agent. Older 2.2
 * agents may omit metadata entirely; a partial record is not fabricated into a
 * complete one — returning null is the honest result.
 */
export function fromFdc3Metadata(raw: unknown): ContextMetadata | null {
  if (!isRecord(raw)) return null;
  const source = normalizeAppIdentifier(raw['source']);
  const timestamp = normalizeTimestamp(raw['timestamp']);
  const rawTraceId = raw['traceId'];
  const traceId = isSafeText(rawTraceId, MAX_TRACE_ID_LENGTH) ? rawTraceId.trim() : null;
  if (source === null || timestamp === null || traceId === null) return null;

  const optional = sanitizeAppMetadata({
    ...(raw['signature'] !== undefined ? { signature: raw['signature'] } : {}),
    ...(raw['antiReplay'] !== undefined ? { antiReplay: raw['antiReplay'] } : {}),
    ...(raw['custom'] !== undefined ? { custom: raw['custom'] } : {}),
  });
  const extra = optional.ok ? optional.metadata : {};
  return {
    source,
    timestamp,
    traceId,
    ...(extra.signature !== undefined ? { signature: extra.signature } : {}),
    ...(extra.antiReplay !== undefined ? { antiReplay: extra.antiReplay } : {}),
    ...(extra.custom !== undefined ? { custom: extra.custom } : {}),
  };
}

/**
 * Projects delivered metadata back to the app-providable shape for forwarding
 * into an intent raise. `source` and `timestamp` are intentionally dropped: the
 * receiving hop always owns those fields.
 */
export function toAppProvidableMetadata(metadata: ContextMetadata): AppProvidableContextMetadata {
  return {
    traceId: metadata.traceId,
    ...(metadata.signature !== undefined ? { signature: metadata.signature } : {}),
    ...(metadata.antiReplay !== undefined ? { antiReplay: metadata.antiReplay } : {}),
    ...(metadata.custom !== undefined ? { custom: metadata.custom } : {}),
  };
}

export function metadataForWire(metadata: ContextMetadata): Record<string, unknown> {
  return {
    source: { ...metadata.source },
    timestamp: metadata.timestamp,
    traceId: metadata.traceId,
    ...(metadata.signature !== undefined ? { signature: { ...metadata.signature } } : {}),
    ...(metadata.antiReplay !== undefined ? { antiReplay: { ...metadata.antiReplay } } : {}),
    ...(metadata.custom !== undefined
      ? { custom: JSON.parse(JSON.stringify(metadata.custom)) as Record<string, unknown> }
      : {}),
  };
}

/** Reads the standard FDC3 instrument ticker, tolerating `ticker` at top level. */
export function readInstrumentTicker(context: Context | null | undefined): string | null {
  if (context === null || context === undefined || context.type !== 'fdc3.instrument') return null;
  const id = context['id'];
  const fromId = isRecord(id) ? id['ticker'] : undefined;
  const direct = context['ticker'];
  const candidate = typeof fromId === 'string' ? fromId : typeof direct === 'string' ? direct : null;
  if (candidate === null) return null;
  const ticker = candidate.trim();
  return ticker.length > 0 && ticker.length <= 32 ? ticker : null;
}

/**
 * Reads the Lattice trace id from an explicit `nai.lattice.trace` context only.
 * Never reads an FDC3 metadata trace id: those are different namespaces.
 */
export function readLatticeTraceId(context: Context | null | undefined): string | null {
  if (context === null || context === undefined) return null;
  if (context.type !== 'nai.lattice.trace') return null;
  const direct = context['traceId'] ?? context['trace_id'];
  if (typeof direct === 'string' && direct.trim().length > 0) return direct.trim();
  const id = context['id'];
  if (isRecord(id)) {
    const nested = id['traceId'] ?? id['trace_id'];
    if (typeof nested === 'string' && nested.trim().length > 0) return nested.trim();
  }
  return null;
}
