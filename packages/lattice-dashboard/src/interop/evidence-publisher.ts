/**
 * Durable interoperability evidence publisher.
 *
 * The Interop Inspector remains the bounded session view. This publisher adds
 * an asynchronous, bounded path to the canonical Lattice telemetry ledger:
 *
 *   journal.record (hot path) -> enqueue only -> batched POST -> host
 *   -> observability.log.v1 event.append
 *
 * It never blocks message delivery, never creates another database and never
 * sends context bodies, signature bytes, arbitrary custom metadata or
 * financial payloads. FDC3 trace identity and the Lattice/W3C trace identity
 * stay separate fields.
 */

import { ref, type Ref } from 'vue';
import type { InteropJournal, InteropJournalEntry } from './journal';

export const INTEROP_EVIDENCE_SCHEMA = 'nai.interop.evidence.v1';
export const INTEROP_EVIDENCE_URL = '/lattice/api/interop/evidence';

export interface InteropEvidenceEnvelope {
  at: string;
  kind: string;
  direction: string;
  channel: string;
  source: { appId: string; instanceId?: string } | null;
  destination: { appId: string; instanceId?: string } | null;
  contextType: string | null;
  intent: string | null;
  resolution: string | null;
  fdc3TraceId: string | null;
  latticeTraceId: string | null;
  payloadBytes: number;
  failureClass: string | null;
  summary: Record<string, string | number | boolean | null> | null;
  metadata: {
    hasSignature: boolean;
    hasAntiReplay: boolean;
    hasCustom: boolean;
    customBytes: number;
  } | null;
}

export interface InteropEvidenceStatus {
  pending: number;
  delivered: number;
  dropped: number;
  lastError: string | null;
  inFlight: boolean;
}

export interface InteropEvidencePublisherOptions {
  journal?: InteropJournal;
  url?: string;
  fetchImpl?: typeof fetch | null;
  batchSize?: number;
  flushIntervalMs?: number;
  maxQueue?: number;
  maxAttempts?: number;
}

interface QueuedEvidence {
  event: InteropEvidenceEnvelope;
  attempts: number;
}

function identity(value: { appId: string; instanceId?: string } | null): {
  appId: string;
  instanceId?: string;
} | null {
  if (value === null) return null;
  return {
    appId: value.appId,
    ...(value.instanceId !== undefined ? { instanceId: value.instanceId } : {}),
  };
}

export function toEvidenceEnvelope(entry: InteropJournalEntry): InteropEvidenceEnvelope {
  return {
    at: entry.at,
    kind: entry.kind,
    direction: entry.direction,
    channel: entry.channel,
    source: identity(entry.source),
    destination: identity(entry.destination),
    contextType: entry.contextType,
    intent: entry.intent,
    resolution: entry.resolution,
    fdc3TraceId: entry.fdc3TraceId,
    latticeTraceId: entry.latticeTraceId,
    payloadBytes: entry.payloadBytes,
    failureClass: entry.failureClass,
    summary: entry.summary === null ? null : { ...entry.summary },
    metadata: entry.metadata === null ? null : { ...entry.metadata },
  };
}

export class InteropEvidencePublisher {
  readonly status: Ref<InteropEvidenceStatus> = ref({
    pending: 0,
    delivered: 0,
    dropped: 0,
    lastError: null,
    inFlight: false,
  });

  private readonly url: string;
  private readonly fetchImpl: typeof fetch | null;
  private readonly batchSize: number;
  private readonly flushIntervalMs: number;
  private readonly maxQueue: number;
  private readonly maxAttempts: number;
  private queue: QueuedEvidence[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight = false;
  private delivered = 0;
  private dropped = 0;
  private lastError: string | null = null;
  private unsubscribe: (() => void) | null = null;

  constructor(options: InteropEvidencePublisherOptions = {}) {
    this.url = options.url ?? INTEROP_EVIDENCE_URL;
    this.fetchImpl =
      options.fetchImpl !== undefined
        ? options.fetchImpl
        : typeof globalThis.fetch === 'function'
          ? globalThis.fetch.bind(globalThis)
          : null;
    this.batchSize = Math.max(1, Math.min(50, options.batchSize ?? 20));
    this.flushIntervalMs = Math.max(250, options.flushIntervalMs ?? 2_000);
    this.maxQueue = Math.max(10, Math.min(2_000, options.maxQueue ?? 200));
    this.maxAttempts = Math.max(1, Math.min(10, options.maxAttempts ?? 3));
    if (options.journal !== undefined) this.attach(options.journal);
  }

  attach(journal: InteropJournal): void {
    this.unsubscribe?.();
    this.unsubscribe = journal.onRecord((entry) => this.enqueue(entry));
  }

  enqueue(entry: InteropJournalEntry): void {
    this.queue.push({ event: toEvidenceEnvelope(entry), attempts: 0 });
    while (this.queue.length > this.maxQueue) {
      this.queue.shift();
      this.dropped += 1;
    }
    this.publishStatus();
    this.schedule(this.flushIntervalMs);
  }

  /** Test/host hook; the hot path only enqueues. */
  async flush(): Promise<void> {
    if (this.inFlight || this.queue.length === 0) return;
    if (this.fetchImpl === null) {
      this.lastError = 'fetch is unavailable';
      this.publishStatus();
      return;
    }
    this.inFlight = true;
    this.publishStatus();
    const batch = this.queue.splice(0, this.batchSize);
    try {
      const response = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        cache: 'no-store',
        credentials: 'same-origin',
        body: JSON.stringify({
          schema: INTEROP_EVIDENCE_SCHEMA,
          events: batch.map((item) => item.event),
        }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      this.delivered += batch.length;
      this.lastError = null;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : 'evidence publish failed';
      // Requeue the failed batch as one ordered prefix: a retry must not
      // reorder evidence for the same channel/trace.
      const retry: QueuedEvidence[] = [];
      for (const item of batch) {
        item.attempts += 1;
        if (item.attempts < this.maxAttempts) {
          retry.push(item);
        } else {
          this.dropped += 1;
        }
      }
      if (retry.length > 0) this.queue.unshift(...retry);
      while (this.queue.length > this.maxQueue) {
        this.queue.pop();
        this.dropped += 1;
      }
    } finally {
      this.inFlight = false;
      this.publishStatus();
      if (this.queue.length > 0) {
        const retryDelay = Math.min(
          this.flushIntervalMs * 2 ** Math.min(4, this.queue[0]?.attempts ?? 0),
          30_000,
        );
        this.schedule(retryDelay);
      }
    }
  }

  dispose(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  private schedule(delay: number): void {
    if (this.timer !== null || this.inFlight || this.queue.length === 0) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, delay);
  }

  private publishStatus(): void {
    this.status.value = {
      pending: this.queue.length,
      delivered: this.delivered,
      dropped: this.dropped,
      lastError: this.lastError,
      inFlight: this.inFlight,
    };
  }
}
