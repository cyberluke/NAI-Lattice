/**
 * Bounded, in-memory journal of FDC3 interop envelopes.
 *
 * This is deliberately NOT a telemetry database and NOT a payload recorder:
 *
 * - at most 200 entries, lost on reload;
 * - only envelope metadata and a whitelist of non-sensitive identifiers;
 * - no arbitrary context fields, no question text, no contact data, no
 *   signature bytes and no `metadata.custom` values;
 * - the FDC3 `traceId` and a Lattice/W3C `traceId` are stored separately.
 *
 * The canonical Lattice ledger stays the durable evidence plane. The journal
 * exists so the Interop Inspector can answer "who sent what, to which app, on
 * which channel, and under which trace" without becoming a second store.
 */

import type {
  AppIdentifier,
  Context,
  ContextMetadata,
} from '../extensions/contracts';
import { readInstrumentTicker, readLatticeTraceId } from './metadata';

export type InteropJournalKind =
  | 'context.broadcast'
  | 'context.received'
  | 'context.cleared'
  | 'intent.request'
  | 'intent.resolved'
  | 'intent.failed'
  | 'app.open'
  | 'app.open.failed'
  | 'app.connect'
  | 'app.connect.failed'
  | 'app.disconnect'
  | 'app.revoked'
  | 'app.navigation'
  | 'channel.join'
  | 'channel.leave'
  | 'message.rejected';

export type InteropDirection = 'local' | 'outbound' | 'inbound';

export type InteropResolution = 'resolved' | 'failed' | 'pending' | null;

export type InteropSummaryValue = string | number | boolean | null;

export interface InteropJournalMeta {
  hasSignature: boolean;
  hasAntiReplay: boolean;
  hasCustom: boolean;
  customBytes: number;
}

export interface InteropJournalEntry {
  id: string;
  at: string;
  kind: InteropJournalKind;
  direction: InteropDirection;
  channel: string;
  source: AppIdentifier | null;
  destination: AppIdentifier | null;
  contextType: string | null;
  intent: string | null;
  resolution: InteropResolution;
  /** FDC3 3.0 workflow trace id (metadata.traceId). */
  fdc3TraceId: string | null;
  /** Lattice/W3C trace id carried inside a nai.lattice.trace context. */
  latticeTraceId: string | null;
  payloadBytes: number;
  summary: Record<string, InteropSummaryValue> | null;
  metadata: InteropJournalMeta | null;
  error: string | null;
  failureClass: string | null;
}

export interface InteropJournalInput {
  kind: InteropJournalKind;
  direction: InteropDirection;
  channel?: string;
  source?: AppIdentifier | null;
  destination?: AppIdentifier | null;
  context?: Context | null;
  /** Explicit context type for events that have no context payload (clear). */
  contextType?: string | null;
  /**
   * Current Lattice trace id for correlation when the envelope itself is not a
   * nai.lattice.trace context. A trace context wins over this override.
   */
  latticeTraceId?: string | null;
  intent?: string | null;
  resolution?: InteropResolution;
  metadata?: ContextMetadata | null;
  error?: string | null;
  failureClass?: string | null;
  now?: Date;
  /** Stable id factory for tests; defaults to a monotonic id. */
  idFactory?: () => string;
}

const DEFAULT_LIMIT = 200;
const MAX_ERROR_LENGTH = 400;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeString(value: unknown, maxLength = 200): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maxLength ? trimmed : null;
}

function safeNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function cloneIdentifier(identifier: AppIdentifier | null | undefined): AppIdentifier | null {
  if (identifier === null || identifier === undefined) return null;
  return {
    appId: identifier.appId,
    ...(identifier.instanceId !== undefined ? { instanceId: identifier.instanceId } : {}),
    ...(identifier.desktopAgent !== undefined ? { desktopAgent: identifier.desktopAgent } : {}),
  };
}

function byteLength(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}

/**
 * Whitelisted context summary. Everything not explicitly safe is omitted.
 * Instrument/organization names are public market identifiers; arbitrary
 * context strings are not recorded.
 */
export function summarizeContext(
  context: Context | null | undefined,
  metadata: ContextMetadata | null | undefined,
): Record<string, InteropSummaryValue> | null {
  if (context === null || context === undefined) return null;
  const summary: Record<string, InteropSummaryValue> = { type: context.type };

  if (context.type === 'fdc3.instrument') {
    const ticker = readInstrumentTicker(context);
    if (ticker !== null) summary['ticker'] = ticker;
    const name = safeString(context['name'], 200);
    if (name !== null) summary['name'] = name;
  } else if (context.type === 'fdc3.organization') {
    const name = safeString(context['name'], 200);
    if (name !== null) summary['name'] = name;
    const id = context['id'];
    if (isRecord(id)) {
      const lei = safeString(id['LEI'], 64);
      if (lei !== null) summary['lei'] = lei;
    }
  } else if (context.type === 'nai.lattice.trace') {
    const traceId = readLatticeTraceId(context);
    if (traceId !== null) summary['latticeTraceId'] = traceId;
  } else if (context.type === 'nai.lattice.time-range') {
    const mode = safeString(context['mode'], 20);
    if (mode !== null) summary['mode'] = mode;
    const sinceMs = safeNumber(context['sinceMs']);
    if (sinceMs !== null) summary['sinceMs'] = sinceMs;
    const untilMs = safeNumber(context['untilMs']);
    if (untilMs !== null) summary['untilMs'] = untilMs;
    const preset = safeString(context['preset'], 40);
    if (preset !== null) summary['preset'] = preset;
  } else if (context.type === 'nai.npilot.research') {
    const instrument = context['instrument'];
    if (isRecord(instrument) && instrument['type'] === 'fdc3.instrument') {
      const ticker = readInstrumentTicker(instrument as Context);
      if (ticker !== null) summary['ticker'] = ticker;
    }
    const question = context['question'];
    if (typeof question === 'string') summary['questionChars'] = question.length;
    const appIds = context['appIds'];
    if (Array.isArray(appIds)) summary['appCount'] = appIds.length;
  } else if (context.type === 'nai.lattice.remoteApp') {
    const appId = safeString(context['appId'], 200);
    if (appId !== null) summary['remoteAppId'] = appId;
    const origin = safeString(context['origin'], 300);
    if (origin !== null) summary['origin'] = origin;
  }

  if (metadata?.custom !== undefined) {
    summary['customBytes'] = byteLength(metadata.custom);
  }
  return summary;
}

export class InteropJournal {
  private readonly limit: number;
  private entries: InteropJournalEntry[] = [];
  private listeners = new Set<() => void>();
  private recordListeners = new Set<(entry: InteropJournalEntry) => void>();
  private sequence = 0;

  constructor(limit = DEFAULT_LIMIT) {
    this.limit = Math.max(1, Math.min(2_000, Math.trunc(limit)));
  }

  record(input: InteropJournalInput): InteropJournalEntry {
    const now = input.now ?? new Date();
    const context = input.context ?? null;
    const metadata = input.metadata ?? null;
    this.sequence += 1;
    const entry: InteropJournalEntry = {
      id: input.idFactory?.() ?? `interop-${this.sequence}-${now.getTime().toString(36)}`,
      at: now.toISOString(),
      kind: input.kind,
      direction: input.direction,
      channel: input.channel ?? 'nai.lattice',
      source: cloneIdentifier(input.source),
      destination: cloneIdentifier(input.destination),
      contextType: context?.type ?? input.contextType ?? null,
      intent: input.intent ?? null,
      resolution: input.resolution ?? null,
      fdc3TraceId: metadata?.traceId ?? null,
      latticeTraceId: readLatticeTraceId(context) ?? input.latticeTraceId ?? null,
      payloadBytes: context === null ? 0 : byteLength(context),
      summary: summarizeContext(context, metadata),
      metadata:
        metadata === null
          ? null
          : {
              hasSignature: metadata.signature !== undefined,
              hasAntiReplay: metadata.antiReplay !== undefined,
              hasCustom: metadata.custom !== undefined,
              customBytes: metadata.custom === undefined ? 0 : byteLength(metadata.custom),
            },
      error:
        input.error === null || input.error === undefined
          ? null
          : input.error.slice(0, MAX_ERROR_LENGTH),
      failureClass:
        input.failureClass === null || input.failureClass === undefined
          ? null
          : input.failureClass.slice(0, 80),
    };
    this.entries.push(entry);
    while (this.entries.length > this.limit) this.entries.shift();
    this.notifyRecord(entry);
    this.notify();
    return this.cloneEntry(entry);
  }

  snapshot(): InteropJournalEntry[] {
    return this.entries.map((entry) => this.cloneEntry(entry));
  }

  clear(): void {
    if (this.entries.length === 0) return;
    this.entries = [];
    this.notify();
  }

  size(): number {
    return this.entries.length;
  }

  onChange(handler: () => void): () => void {
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  /** Observers see one bounded, already-redacted entry; no payload bodies. */
  onRecord(handler: (entry: InteropJournalEntry) => void): () => void {
    this.recordListeners.add(handler);
    return () => {
      this.recordListeners.delete(handler);
    };
  }

  private cloneEntry(entry: InteropJournalEntry): InteropJournalEntry {
    return {
      ...entry,
      source: cloneIdentifier(entry.source),
      destination: cloneIdentifier(entry.destination),
      summary: entry.summary === null ? null : { ...entry.summary },
      metadata: entry.metadata === null ? null : { ...entry.metadata },
    };
  }

  private notifyRecord(entry: InteropJournalEntry): void {
    for (const listener of this.recordListeners) {
      try {
        listener(this.cloneEntry(entry));
      } catch {
        // A telemetry observer must never affect delivery.
      }
    }
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // An inspector subscriber must not break interop delivery.
      }
    }
  }
}
