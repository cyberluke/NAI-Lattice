import { describe, expect, it, vi } from 'vitest';
import {
  MARKET_WATCHLIST_TICKER_ID,
  MODULE_PUBLISH_SCHEMA,
  ModuleTickerPublisher,
} from '../src/modules/tickerPublisher';
import type { MarketsStore } from '../src/markets/store';

function fakeMarkets(quotes: Array<{ symbol: string; price: number; changePct: number }>): MarketsStore {
  return {
    refresh: vi.fn(async () => undefined),
    quotes: { value: quotes },
  } as unknown as MarketsStore;
}

function fakeDocument(hidden = false): Document {
  return {
    visibilityState: hidden ? 'hidden' : 'visible',
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  } as unknown as Document;
}

describe('module ticker publisher', () => {
  it('publishes one bounded watchlist snapshot through the Lattice endpoint', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200 }) as unknown as Response);
    const quotes = Array.from({ length: 20 }, (_, index) => ({
      symbol: `SYM${index}`,
      price: 100 + index,
      changePct: index / 10,
    }));
    const publisher = new ModuleTickerPublisher({
      markets: fakeMarkets(quotes),
      documentImpl: fakeDocument(),
      fetchImpl,
      intervalMs: 1_000,
    });
    publisher.start();
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    publisher.stop();

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/lattice/api/modules/publish');
    expect(init.method).toBe('POST');
    const body = JSON.parse(String(init.body)) as {
      schema: string;
      widgetId: string;
      items: unknown[];
      ttlMs: number;
    };
    expect(body.schema).toBe(MODULE_PUBLISH_SCHEMA);
    expect(body.widgetId).toBe(MARKET_WATCHLIST_TICKER_ID);
    expect(body.items).toHaveLength(12);
    expect(body.ttlMs).toBe(15_000);
  });

  it('does not read the provider or publish while the dashboard is hidden', async () => {
    const refresh = vi.fn(async () => undefined);
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200 }) as unknown as Response);
    const publisher = new ModuleTickerPublisher({
      markets: { refresh, quotes: { value: [] } } as unknown as MarketsStore,
      documentImpl: fakeDocument(true),
      fetchImpl,
    });
    publisher.start();
    publisher.stop();
    expect(refresh).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('publishes an empty item list when the provider has no quotes', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200 }) as unknown as Response);
    const publisher = new ModuleTickerPublisher({
      markets: fakeMarkets([]),
      documentImpl: fakeDocument(),
      fetchImpl,
    });
    publisher.start();
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    publisher.stop();
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body)).items).toEqual([]);
  });
});
