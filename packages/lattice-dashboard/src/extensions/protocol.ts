/**
 * NAI module host protocol v1.
 *
 * Parent shell and a sandboxed extension iframe exchange small JSON messages.
 * The protocol is capability-gated, versioned and deliberately boring: no eval,
 * no shared DOM, no direct network, no inherited host privileges.
 */

import type { ExtensionCapability } from './manifest';
import type { Context, DirectoryApp } from './contracts';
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
  'investigation.get',
  'investigation.setTimeRange',
  'investigation.focusTrace',
  'config.save',
  'catalog.open',
  'host.status',
  'ticker.state',
  'ticker.setPaused',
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
  'investigation.get': 'investigation.read',
  'investigation.setTimeRange': 'investigation.control',
  'investigation.focusTrace': 'investigation.control',
  'config.save': 'workspace.config',
  'catalog.open': 'catalog.open',
  'host.status': null,
  'ticker.state': 'ticker.read',
  'ticker.setPaused': 'ticker.control',
};

export function capabilityForMethod(method: ModuleRequestMethod): ExtensionCapability | null {
  return METHOD_CAPABILITY[method];
}

export type ModuleToHostMessage =
  | { v: 1; kind: 'hello'; moduleId: string; instanceId: string }
  | { v: 1; kind: 'ready'; status: 'ok' | 'degraded' | 'failed'; detail?: string }
  | { v: 1; kind: 'request'; id: string; method: ModuleRequestMethod; params?: unknown }
  | { v: 1; kind: 'context'; context: Context }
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
      return { ok: true, message: { v: 1, kind: 'context', context: context as Context } };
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

/** Host frame URL for an installed extension version. */
export function extensionEntryUrl(id: string, version: string, entry: string): string {
  return `/lattice/extensions/${encodeURIComponent(id)}/${encodeURIComponent(version)}/${entry}`;
}
