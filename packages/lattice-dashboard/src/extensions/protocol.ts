/**
 * NAI module host protocol v1.
 *
 * Parent shell and a sandboxed extension iframe exchange small JSON messages.
 * The protocol is capability-gated, versioned and deliberately boring: no eval,
 * no shared DOM, no direct network, no inherited host privileges.
 */

import type { ExtensionCapability } from './manifest';
import type {
  AppProvidableContextMetadata,
  Context,
  ContextMetadata,
  DirectoryApp,
} from './contracts';
import type { HostMetrics } from '../host/host-metrics';
import type { NpilotAIOpsRequest } from '../npilot/bridge';
import type { TickerPublicState } from '../ticker/public';

export const MODULE_PROTOCOL_VERSION = 1 as const;
export const MAX_MODULE_MESSAGE_BYTES = 256 * 1024;
export const MAX_TELEMETRY_BATCH = 200;
export const MAX_TELEMETRY_ROWS = 5000;

export const MODULE_REQUEST_METHODS = [
  'telemetry.recent',
  'telemetry.query',
  'telemetry.subscribe',
  'telemetry.unsubscribe',
  'fdc3.broadcast',
  'fdc3.raiseIntent',
  'fdc3.getDirectory',
  'fdc3.clearContext',
  'investigation.get',
  'investigation.setTimeRange',
  'investigation.focusTrace',
  'config.save',
  'catalog.open',
  'host.status',
  // Read-only host observation surfaces. `host.metrics` returns the same
  // sanitised sample as GET /lattice/api/host-metrics; it never grants the
  // sandbox network access. `aiops.*` is a bounded N-Pilot handoff owned by
  // the shell, not a native execution primitive.
  'host.metrics',
  'aiops.status',
  'aiops.request',
  'ticker.state',
  'ticker.setPaused',
  'widgets.publish',
  'signal.request',
  'signal.search',
  'signal.pin',
  'signal.status',
  'signal.cancel',
  'external.open',
] as const;

export type ModuleRequestMethod = (typeof MODULE_REQUEST_METHODS)[number];

const METHOD_CAPABILITY: Record<ModuleRequestMethod, ExtensionCapability | null> = {
  'telemetry.recent': 'telemetry.read',
  'telemetry.query': 'telemetry.read',
  'telemetry.subscribe': 'telemetry.subscribe',
  'telemetry.unsubscribe': 'telemetry.subscribe',
  'fdc3.broadcast': 'fdc3.broadcast',
  'fdc3.raiseIntent': 'fdc3.intent',
  'fdc3.getDirectory': null,
  'fdc3.clearContext': 'fdc3.broadcast',
  'investigation.get': 'investigation.read',
  'investigation.setTimeRange': 'investigation.control',
  'investigation.focusTrace': 'investigation.control',
  'config.save': 'workspace.config',
  'catalog.open': 'catalog.open',
  'host.status': null,
  'host.metrics': 'host.metrics.read',
  'aiops.status': null,
  'aiops.request': 'aiops.request',
  'ticker.state': 'ticker.read',
  'ticker.setPaused': 'ticker.control',
  'widgets.publish': 'widgets.publish',
  'signal.request': 'signal.read',
  'signal.search': 'signal.stream',
  'signal.pin': 'signal.pin',
  'signal.status': null,
  'signal.cancel': null,
  'external.open': 'external.open',
};

/** JSON endpoints a sandbox may request. Streaming is a separate method. */
export const SIGNAL_REQUEST_ENDPOINTS = [
  'health',
  'search',
  'discover',
  'trends',
  'mesh',
  'mesh/field',
  'mesh/connections',
  'mesh/analytics',
  'mesh/relation',
  'mesh/document',
  'mesh/observations',
] as const;
export type SignalRequestEndpoint = (typeof SIGNAL_REQUEST_ENDPOINTS)[number];

export interface SignalRequestParams {
  endpoint: SignalRequestEndpoint;
  params?: Record<string, unknown>;
  /** Newer calls with the same key abort the previous remote request. */
  key?: string;
  investigationId?: string;
  timeoutMs?: number;
}

export interface SignalSearchParams {
  query: string;
  language?: 'cs' | 'en';
  page?: number;
  key?: string;
  investigationId?: string;
  /** Bounded event count; the host stream itself is always bounded. */
  maxEvents?: number;
}

export interface SignalPinParams {
  kind: 'article' | 'dossier' | 'relation' | 'research' | 'snapshot' | 'media';
  title?: string;
  query?: string;
  snapshotId?: string;
  relationId?: string;
  documentId?: string;
  url?: string;
  payload?: unknown;
  key?: string;
}

export interface SignalCancelParams {
  key: string;
}

export interface ExternalOpenParams {
  /** Absolute https URL; private/loopback hosts and credentials are rejected. */
  url: string;
}

/** Sanitised host observation sample returned by `host.metrics`. */
export interface HostMetricsResult {
  metrics: HostMetrics;
  /** Shell receipt time, not a fabricated host timestamp. */
  fetchedAt: number;
}

/** Read-only availability of the host-owned N-Pilot AIOps handoff. */
export interface AiopsStatusResult {
  available: boolean;
  detail: string | null;
}

/** Bounded N-Pilot AIOps request; the bridge validates and re-bounds it. */
export interface AiopsRequestParams {
  request: NpilotAIOpsRequest;
}

/**
 * Typed values for a declared toolbar widget. Values are scalars (or string
 * arrays for ticker messages) keyed by the widget's declared channels; the
 * host rejects unknown channels and oversized payloads.
 */
export interface WidgetPublishParams {
  widgetId: string;
  state?: 'measured' | 'estimated' | 'stale' | 'unavailable' | 'error';
  label?: string;
  detail?: string;
  source?: string;
  /** Maximum 15 s in the desktop shell; the host clamps to 60 s. */
  ttlMs?: number;
  channels: Record<
    string,
    | string
    | number
    | boolean
    | null
    | string[]
    | { value: string | number | boolean | null; unit?: string; state?: string; detail?: string }
  >;
  messages?: string[];
}

export function capabilityForMethod(method: ModuleRequestMethod): ExtensionCapability | null {
  return METHOD_CAPABILITY[method];
}

export type ModuleToHostMessage =
  | { v: 1; kind: 'hello'; moduleId: string; instanceId: string }
  | { v: 1; kind: 'ready'; status: 'ok' | 'degraded' | 'failed'; detail?: string }
  | { v: 1; kind: 'request'; id: string; method: ModuleRequestMethod; params?: unknown }
  | {
      v: 1;
      kind: 'context';
      context: Context;
      metadata?: AppProvidableContextMetadata;
    }
  | { v: 1; kind: 'event'; event: string; data?: unknown };

export interface HostInitMessage {
  v: 1;
  kind: 'init';
  sdkVersion: 1;
  instanceId: string;
  moduleId: string;
  moduleName: string;
  moduleVersion: string;
  capabilities: ExtensionCapability[];
  theme: { contract: string; tokens: Record<string, string> };
  config: Record<string, unknown>;
  investigation: InvestigationWindow;
  connection: { state: string; cursor: number; detail?: string };
  fdc3: {
    appId: string;
    intents: string[];
    contexts: { publishes: string[]; subscribes: string[] };
    currentContexts: Record<string, Context>;
    /**
     * FDC3 3.0 metadata subset implemented by this host. Informational, so a
     * module can label its own capabilities honestly.
     */
    metadata: {
      contract: 'fdc3.contextMetadata';
      version: '3.0-subset';
      source: true;
      trace: true;
    };
    /** Metadata for the current contexts, when the host has it. */
    currentContextsMetadata: Record<string, ContextMetadata>;
  };
  /** Present only when the manifest declares `ticker.read`. */
  ticker?: TickerPublicState;
}

export interface HostResponseMessage {
  v: 1;
  kind: 'response';
  id: string;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

export type HostEventName =
  | 'telemetry.batch'
  | 'telemetry.gap'
  | 'telemetry.status'
  | 'context'
  | 'intent'
  | 'context-cleared'
  | 'theme'
  | 'investigation'
  | 'config'
  | 'connection'
  | 'ticker'
  | 'dispose';

export interface HostEventMessage {
  v: 1;
  kind: 'event';
  event: HostEventName;
  data?: unknown;
}

export type HostToModuleMessage = HostInitMessage | HostResponseMessage | HostEventMessage;

export interface InvestigationWindow {
  mode: 'live' | 'fixed';
  /** Inclusive lower bound in UTC ms; null means the bounded live window. */
  sinceMs: number | null;
  /** Exclusive upper bound in UTC ms; null means "now" in live mode. */
  untilMs: number | null;
  preset: string | null;
}

export interface TelemetryFilter {
  component?: string;
  level?: string;
  q?: string;
}

export interface TelemetryRecentParams {
  limit?: number;
  filter?: TelemetryFilter;
}

export interface TelemetryQueryParams {
  sinceMs: number;
  untilMs?: number;
  filter?: TelemetryFilter;
  limit?: number;
}

export interface TelemetrySubscribeParams {
  filter?: TelemetryFilter;
  /** Optional starting cursor; defaults to the current ingested cursor. */
  afterSequence?: number;
}

export interface TelemetrySubscribeResult {
  subscriptionId: string;
  afterSequence: number;
}

export interface TelemetryBatch {
  subscriptionId: string;
  records: unknown[];
  dropped: number;
  nextSequence: number;
}

export interface RaiseIntentParams {
  intent: string;
  context: Context;
  /** FDC3 3.0 app-provided metadata, forwarded with the intent. */
  metadata?: AppProvidableContextMetadata;
}

export interface TimeRangeParams {
  mode: 'live' | 'fixed';
  sinceMs?: number | null;
  untilMs?: number | null;
  preset?: string | null;
}

export interface DirectoryResult {
  apps: DirectoryApp[];
  intents: Array<{ intent: string; appIds: string[] }>;
}

const ID_RE = /^[A-Za-z0-9:_-]{1,80}$/;
const EVENT_RE = /^[a-z][a-z0-9.-]{0,80}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function byteLength(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function isMethod(value: string): value is ModuleRequestMethod {
  return (MODULE_REQUEST_METHODS as readonly string[]).includes(value);
}

export function parseModuleMessage(
  raw: unknown,
): { ok: true; message: ModuleToHostMessage } | { ok: false; error: string } {
  if (!isRecord(raw)) return { ok: false, error: 'message must be an object' };
  if (raw['v'] !== MODULE_PROTOCOL_VERSION) return { ok: false, error: 'unsupported protocol version' };
  if (byteLength(raw) > MAX_MODULE_MESSAGE_BYTES) {
    return { ok: false, error: `message exceeds ${MAX_MODULE_MESSAGE_BYTES} bytes` };
  }

  const kind = raw['kind'];
  switch (kind) {
    case 'hello': {
      const moduleId = raw['moduleId'];
      const instanceId = raw['instanceId'];
      if (typeof moduleId !== 'string' || typeof instanceId !== 'string') {
        return { ok: false, error: 'hello requires moduleId and instanceId' };
      }
      return { ok: true, message: { v: 1, kind: 'hello', moduleId, instanceId } };
    }
    case 'ready': {
      const status = raw['status'];
      if (status !== 'ok' && status !== 'degraded' && status !== 'failed') {
        return { ok: false, error: 'ready.status is invalid' };
      }
      const detail = typeof raw['detail'] === 'string' ? raw['detail'].slice(0, 500) : undefined;
      return { ok: true, message: { v: 1, kind: 'ready', status, ...(detail !== undefined ? { detail } : {}) } };
    }
    case 'request': {
      const id = raw['id'];
      const method = raw['method'];
      if (typeof id !== 'string' || !ID_RE.test(id)) {
        return { ok: false, error: 'request.id is invalid' };
      }
      if (typeof method !== 'string' || !isMethod(method)) {
        return { ok: false, error: `unknown request method: ${String(method)}` };
      }
      return {
        ok: true,
        message: { v: 1, kind: 'request', id, method, ...(raw['params'] !== undefined ? { params: raw['params'] } : {}) },
      };
    }
    case 'context': {
      const context = raw['context'];
      if (!isRecord(context) || typeof context['type'] !== 'string') {
        return { ok: false, error: 'context message requires an FDC3 context object' };
      }
      const metadata = raw['metadata'];
      if (metadata !== undefined && (!isRecord(metadata) || Array.isArray(metadata))) {
        return { ok: false, error: 'context.metadata must be an object' };
      }
      return {
        ok: true,
        message: {
          v: 1,
          kind: 'context',
          context: context as Context,
          ...(metadata !== undefined
            ? { metadata: metadata as AppProvidableContextMetadata }
            : {}),
        },
      };
    }
    case 'event': {
      const event = raw['event'];
      if (typeof event !== 'string' || !EVENT_RE.test(event)) {
        return { ok: false, error: 'event name is invalid' };
      }
      return {
        ok: true,
        message: { v: 1, kind: 'event', event, ...(raw['data'] !== undefined ? { data: raw['data'] } : {}) },
      };
    }
    default:
      return { ok: false, error: `unknown message kind: ${String(kind)}` };
  }
}

/** Host URL for a package-relative asset declared in `integrity.files`. */
export function extensionAssetUrl(id: string, version: string, path: string): string {
  const encodedPath = path
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `/lattice/extensions/${encodeURIComponent(id)}/${encodeURIComponent(version)}/${encodedPath}`;
}

/** Host frame URL for an installed extension version. */
export function extensionEntryUrl(id: string, version: string, entry: string): string {
  return extensionAssetUrl(id, version, entry);
}
