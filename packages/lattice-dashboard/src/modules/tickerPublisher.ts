import type { MarketsStore } from '../markets/store';

/**
 * Singleton dashboard-owned ticker publisher.
 *
 * The host owns Lattice-native tickers (summary, storage, logs, traces, host
 * metrics, SIGNAL, AIOps). The Markets provider lives in the dashboard, so one
 * read-only publisher attaches to the shared MarketsStore and posts a bounded
 * quote snapshot to the host. When the dashboard is closed the host keeps the
 * last value until its TTL and then reports stale/unavailable — never a fake
 * fresh quote.
 *
 * The publisher is intentionally one timer for the whole shell: modules do not
 * poll the provider or the host independently.
 */

export const MODULE_PUBLISH_SCHEMA = 'nai.lattice.module.publish.v1';
export const MODULE_PUBLISH_ENDPOINT = '/lattice/api/modules/publish';
export const MARKET_WATCHLIST_TICKER_ID = 'nai.lattice.markets-watchlist.ticker';

export interface ModuleTickerPublisherOptions {
  markets: MarketsStore;
  endpoint?: string;
  intervalMs?: number;
  ttlMs?: number;
  fetchImpl?: typeof fetch | null;
  documentImpl?: Document | null;
}

const DEFAULT_INTERVAL_MS = 5_000;
const DEFAULT_TTL_MS = 15_000;
const MAX_ITEMS = 12;

export class ModuleTickerPublisher {
  private readonly markets: MarketsStore;
  private readonly endpoint: string;
  private readonly intervalMs: number;
  private readonly ttlMs: number;
  private readonly fetchImpl: typeof fetch | null;
  private readonly documentImpl: Document | null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inflight = false;
  private stopped = true;
  private readonly onVisibility = (): void => {
    if (this.documentImpl?.visibilityState === 'visible') void this.publish();
  };

  constructor(options: ModuleTickerPublisherOptions) {
    this.markets = options.markets;
    this.endpoint = options.endpoint ?? MODULE_PUBLISH_ENDPOINT;
    this.intervalMs = Math.max(1_000, options.intervalMs ?? DEFAULT_INTERVAL_MS);
    this.ttlMs = Math.max(1_000, Math.min(60_000, options.ttlMs ?? DEFAULT_TTL_MS));
    this.fetchImpl =
      options.fetchImpl === undefined
        ? typeof fetch === 'function'
          ? fetch.bind(globalThis)
          : null
        : options.fetchImpl;
    this.documentImpl =
      options.documentImpl === undefined
        ? typeof document === 'undefined'
          ? null
          : document
        : options.documentImpl;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.documentImpl?.addEventListener('visibilitychange', this.onVisibility);
    void this.publish();
    this.timer = setInterval(() => {
      if (this.documentImpl?.visibilityState !== 'hidden') void this.publish();
    }, this.intervalMs);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.documentImpl?.removeEventListener('visibilitychange', this.onVisibility);
  }

  /** One bounded read + publish. Public for deterministic tests. */
  async publish(): Promise<void> {
    if (this.stopped || this.inflight || this.fetchImpl === null) return;
    if (this.documentImpl?.visibilityState === 'hidden') return;
    this.inflight = true;
    try {
      await this.markets.refresh();
      const items = this.markets.quotes.value
        .slice(0, MAX_ITEMS)
        .map((quote) => ({
          symbol: quote.symbol,
          price: quote.price,
          changePct: quote.changePct,
        }))
        .filter(
          (item) =>
            Number.isFinite(item.price) &&
            Number.isFinite(item.changePct) &&
            item.symbol.length > 0,
        );
      const response = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          schema: MODULE_PUBLISH_SCHEMA,
          widgetId: MARKET_WATCHLIST_TICKER_ID,
          items,
          ttlMs: this.ttlMs,
        }),
      });
      if (!response.ok) {
        throw new Error(`module ticker publish failed: HTTP ${response.status}`);
      }
    } catch {
      // The host keeps the previous bounded value and marks it stale; a
      // provider outage is never turned into a synthetic quote.
    } finally {
      this.inflight = false;
    }
  }
}
