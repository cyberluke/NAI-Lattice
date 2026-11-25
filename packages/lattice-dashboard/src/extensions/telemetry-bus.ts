/**
 * One feed subscription for every analytical module.
 *
 * Adding ten LUSI instances must not create ten upstream subscriptions. This
 * bus subscribes to the dashboard's single `TelemetryFeed` once and fans out
 * bounded, filtered batches to extension bridges. Historical queries stay on
 * the server query API; the bus only carries live records.
 */

import type { LogRecord } from '../telemetry/types';
import type { TelemetryFeed } from '../telemetry/feed';
import type { TelemetryFilter } from './protocol';

export type TelemetryBusSink = (records: readonly LogRecord[], gap: boolean) => void;

const MAX_PUMP_RECORDS = 5_000;

export function matchesTelemetryFilter(record: LogRecord, filter: TelemetryFilter): boolean {
  if (filter.component !== undefined && filter.component.length > 0) {
    if (record.component !== filter.component) return false;
  }
  if (filter.level !== undefined && filter.level.length > 0) {
    if (record.level !== filter.level) return false;
  }
  if (filter.q !== undefined && filter.q.length > 0) {
    const needle = filter.q.toLowerCase();
    if (!record.message.toLowerCase().includes(needle)) return false;
  }
  return true;
}

export class ExtensionTelemetryBus {
  private readonly feed: TelemetryFeed;
  private readonly sinks = new Set<TelemetryBusSink>();
  private unsubscribeFeed: (() => void) | null = null;
  private lastSequence = 0;
  private started = false;
  private disposed = false;

  constructor(feed: TelemetryFeed) {
    this.feed = feed;
  }

  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    this.lastSequence = this.feed.ingestedCursor;
    this.unsubscribeFeed = this.feed.subscribe(() => this.pump());
  }

  dispose(): void {
    this.disposed = true;
    this.sinks.clear();
    if (this.unsubscribeFeed !== null) {
      this.unsubscribeFeed();
      this.unsubscribeFeed = null;
    }
  }

  register(sink: TelemetryBusSink): () => void {
    this.start();
    this.sinks.add(sink);
    return () => {
      this.sinks.delete(sink);
    };
  }

  recent(limit: number, filter: TelemetryFilter = {}): LogRecord[] {
    const bounded = Math.max(1, Math.min(limit, 2_000));
    const all = this.feed.snapshotAfter(0, bounded * 4);
    const matching = all.filter((record) => matchesTelemetryFilter(record, filter));
    return matching.slice(Math.max(0, matching.length - bounded));
  }

  connectionState(): string {
    return this.feed.connection.value;
  }

  cursor(): number {
    return this.feed.ingestedCursor;
  }

  private pump(): void {
    if (this.disposed) return;
    const cursor = this.feed.ingestedCursor;
    if (cursor <= this.lastSequence) return;
    const oldest = this.feed.oldestSeq;
    const gap = oldest !== null && this.lastSequence + 1 < oldest;
    const records = this.feed.snapshotAfter(this.lastSequence, MAX_PUMP_RECORDS);
    if (records.length === 0) {
      this.lastSequence = cursor;
      return;
    }
    this.lastSequence = records[records.length - 1].runtime_sequence;
    for (const sink of this.sinks) {
      try {
        sink(records, gap);
      } catch {
        // One module must not stall the shared bus.
      }
    }
  }
}
