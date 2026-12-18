import { describe, expect, it, vi } from 'vitest';
import { LatticeInteropHub } from '../src/interop/hub';
import { InteropJournal } from '../src/interop/journal';
import {
  DEFAULT_WATCHLIST,
  DemoMarketProvider,
  HttpMarketProvider,
  SignalMarketProvider,
  createMarketProvider,
  loadMarketProviderConfig,
  saveMarketProviderConfig,
  validateProviderBaseUrl,
  type MarketProviderConfig,
} from '../src/markets/provider';
import {
  MarketsStore,
  MARKET_WATCHLIST_STORAGE_KEY,
  MARKET_SELECTED_STORAGE_KEY,
} from '../src/markets/store';

const FIXED_MS = Date.UTC(2026, 10, 26);

class MemoryStorage {
  private values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }

  has(key: string): boolean {
    return this.values.has(key);
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

describe('market providers', () => {
  it('produces deterministic, explicitly demo-labelled data locally', async () => {
    const provider = new DemoMarketProvider({ now: () => FIXED_MS });
    const other = new DemoMarketProvider({ now: () => FIXED_MS });
    const quotes = await provider.quotes(['AAPL', 'MSFT']);
    const again = await other.quotes(['AAPL', 'MSFT']);
    expect(quotes.quotes).toEqual(again.quotes);
    expect(quotes.meta.provenance).toBe('demo');
    expect(quotes.quotes).toHaveLength(2);
    expect(quotes.quotes[0]?.meta.provenance).toBe('demo');

    const candles = await provider.candles('AAPL', '1M');
    expect(candles.candles).toHaveLength(22);
    expect(candles.meta.provenance).toBe('demo');
    expect(candles.candles.every((candle) => Number.isFinite(candle.c))).toBe(true);

    const profile = await provider.profile('AAPL');
    expect(profile.profile?.description).toContain('Synthetic');
    expect(profile.meta.provenance).toBe('demo');

    const news = await provider.news('AAPL', 3);
    expect(news.items).toHaveLength(3);
    expect(news.items[0]?.title).toContain('Demo');
    expect(news.items[0]?.meta.provenance).toBe('demo');
  });

  it('keeps every candle range and the watchlist quote on one last price', async () => {
    const provider = new DemoMarketProvider({ now: () => FIXED_MS });
    const quotes = await provider.quotes(['AAPL']);
    const price = quotes.quotes[0]?.price;
    expect(price).toBeTypeOf('number');
    for (const range of ['1M', '3M', '6M', '1Y'] as const) {
      const result = await provider.candles('AAPL', range);
      expect(result.candles.at(-1)?.c).toBe(price);
    }
    const profile = await provider.profile('AAPL');
    expect(profile.profile?.marketCap).toBe(Math.round((price ?? 0) * 1_000_000_000));
  });

  it('validates provider base URLs and config persistence', () => {
    expect(validateProviderBaseUrl('https://market.example/api').ok).toBe(true);
    expect(validateProviderBaseUrl('/api/markets').ok).toBe(true);
    expect(validateProviderBaseUrl('//evil.example/api').ok).toBe(false);
    expect(validateProviderBaseUrl('http://market.example/api').ok).toBe(false);
    expect(validateProviderBaseUrl('https://user:pass@market.example/api').ok).toBe(false);
    expect(validateProviderBaseUrl('not a url').ok).toBe(false);

    const storage = new MemoryStorage();
    saveMarketProviderConfig({ mode: 'http', baseUrl: 'https://market.example/api' }, storage);
    expect(loadMarketProviderConfig(storage)).toEqual({
      mode: 'http',
      baseUrl: 'https://market.example/api',
    });
    saveMarketProviderConfig({ mode: 'demo' }, storage);
    expect(loadMarketProviderConfig(storage)).toEqual({ mode: 'demo' });
    expect(() =>
      saveMarketProviderConfig({ mode: 'http', baseUrl: 'http://bad.example' }, storage),
    ).toThrow(/HTTPS/);
    expect(createMarketProvider({ mode: 'demo' }).id).toBe('demo');
  });

  it('serves live/delayed provider data and labels cache fallback explicitly', async () => {
    let nowMs = FIXED_MS;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/quotes')) {
        return jsonResponse({
          schema: 'nai.markets.v1',
          meta: { provenance: 'delayed', provider: 'test-feed', asOfMs: FIXED_MS },
          quotes: [
            {
              symbol: 'AAPL',
              name: 'Apple',
              price: 100,
              change: 1.25,
              changePct: 1.27,
              currency: 'USD',
              volume: 1000,
            },
          ],
        });
      }
      if (url.includes('/candles')) {
        return jsonResponse({
          schema: 'nai.markets.v1',
          meta: { provenance: 'live', provider: 'test-feed', asOfMs: FIXED_MS },
          candles: [{ t: FIXED_MS, o: 99, h: 102, l: 98, c: 100, v: 500 }],
        });
      }
      return jsonResponse({ schema: 'nai.markets.v1', meta: { provenance: 'live', provider: 'test-feed', asOfMs: FIXED_MS } });
    });

    const provider = new HttpMarketProvider({
      baseUrl: 'https://market.example/api',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => nowMs,
      cacheTtlMs: 1000,
    });
    const quotes = await provider.quotes(['AAPL']);
    expect(quotes.meta.provenance).toBe('delayed');
    expect(quotes.quotes[0]).toMatchObject({ symbol: 'AAPL', price: 100, currency: 'USD' });
    const candles = await provider.candles('AAPL', '1Y');
    expect(candles.meta.provenance).toBe('live');
    expect(candles.candles).toHaveLength(1);

    nowMs += 5000;
    fetchImpl.mockRejectedValueOnce(new Error('feed offline'));
    const cached = await provider.quotes(['AAPL']);
    expect(cached.meta.provenance).toBe('cached');
    expect(cached.meta.detail).toContain('feed offline');
    expect(cached.quotes).toHaveLength(1);
  });

  it('reports unavailable when the provider has no valid meta or no cache', async () => {
    const invalidMetaFetch = vi.fn(async () =>
      jsonResponse({
        schema: 'nai.markets.v1',
        meta: { provenance: 'unknown', provider: 'test', asOfMs: FIXED_MS },
        quotes: [{ symbol: 'AAPL', price: 100, change: 1, changePct: 1 }],
      }),
    );
    const invalid = new HttpMarketProvider({
      baseUrl: 'https://market.example/api',
      fetchImpl: invalidMetaFetch as unknown as typeof fetch,
      now: () => FIXED_MS,
    });
    const invalidResult = await invalid.quotes(['AAPL']);
    expect(invalidResult.meta.provenance).toBe('unavailable');

    const offlineFetch = vi.fn(async () => {
      throw new Error('no network');
    });
    const offline = new HttpMarketProvider({
      baseUrl: 'https://market.example/api',
      fetchImpl: offlineFetch as unknown as typeof fetch,
      now: () => FIXED_MS,
    });
    const offlineResult = await offline.quotes(['AAPL']);
    expect(offlineResult.meta.provenance).toBe('unavailable');
    expect(offlineResult.meta.detail).toContain('no network');
    expect(offlineResult.quotes).toEqual([]);
  });
});

describe('MarketsStore linked instrument context', () => {
  it('broadcasts fdc3.instrument with a source identity and applies inbound contexts without echo', async () => {
    const storage = new MemoryStorage();
    const journal = new InteropJournal();
    const hub = new LatticeInteropHub({
      journal,
      now: () => new Date(FIXED_MS),
      traceIdFactory: () => 'store-fdc3-trace',
    });
    const store = new MarketsStore({
      storage,
      provider: new DemoMarketProvider({ now: () => FIXED_MS }),
    });
    store.attach(hub);
    await store.refresh();
    expect(store.quotes.value).toHaveLength(DEFAULT_WATCHLIST.length);

    expect(store.select('MSFT')).toBe(true);
    const context = hub.getCurrentContext('fdc3.instrument');
    expect(context).toMatchObject({ type: 'fdc3.instrument', id: { ticker: 'MSFT' } });
    const withMetadata = hub.getCurrentContextWithMetadata('fdc3.instrument');
    expect(withMetadata?.metadata.source.appId).toBe('nai.lattice.markets-watchlist');
    expect(withMetadata?.metadata.traceId).toBe('store-fdc3-trace');
    expect(store.selectionMeta.value?.traceId).toBe('store-fdc3-trace');

    const broadcast = vi.spyOn(hub, 'broadcast');
    expect(
      store.selectFromContext({
        type: 'fdc3.instrument',
        id: { ticker: 'NVDA' },
        name: 'NVIDIA',
      }),
    ).toBe(true);
    expect(broadcast).not.toHaveBeenCalled();
    expect(store.selected.value).toBe('NVDA');
    expect(store.selectedName.value).toBe('NVIDIA');
  });

  it('seeds an empty hub from the restored selection and respects an existing context', () => {
    const journal = new InteropJournal();
    const hub = new LatticeInteropHub({
      journal,
      now: () => new Date(FIXED_MS),
      traceIdFactory: () => 'seed-trace',
    });
    const store = new MarketsStore({
      storage: new MemoryStorage(),
      provider: new DemoMarketProvider({ now: () => FIXED_MS }),
    });
    store.attach(hub);
    expect(hub.getCurrentContext('fdc3.instrument')).toMatchObject({
      type: 'fdc3.instrument',
      id: { ticker: store.selected.value },
    });

    const existingHub = new LatticeInteropHub({
      journal,
      now: () => new Date(FIXED_MS),
      traceIdFactory: () => 'existing-trace',
    });
    existingHub.broadcast(
      { type: 'fdc3.instrument', id: { ticker: 'TSLA' }, name: 'Tesla' },
      { origin: 'shell', source: { appId: 'external.test' } },
    );
    const existingStore = new MarketsStore({
      storage: new MemoryStorage(),
      provider: new DemoMarketProvider({ now: () => FIXED_MS }),
    });
    existingStore.attach(existingHub);
    expect(existingStore.selected.value).toBe('TSLA');
    expect(existingHub.getCurrentContext('fdc3.instrument')).toMatchObject({
      id: { ticker: 'TSLA' },
    });
  });

  it('persists the watchlist and rejects invalid provider configuration without silent fallback', async () => {
    const storage = new MemoryStorage();
    const store = new MarketsStore({
      storage,
      provider: new DemoMarketProvider({ now: () => FIXED_MS }),
    });
    expect(store.addSymbol('tsla')).toBe(true);
    expect(store.watchlist.value).toContain('TSLA');
    expect(JSON.parse(storage.getItem(MARKET_WATCHLIST_STORAGE_KEY) ?? '[]')).toContain('TSLA');

    const restored = new MarketsStore({
      storage,
      provider: new DemoMarketProvider({ now: () => FIXED_MS }),
    });
    expect(restored.watchlist.value).toContain('TSLA');

    const invalid = store.setProviderConfig({ mode: 'http', baseUrl: 'http://bad.example' });
    expect(invalid.ok).toBe(false);
    expect(store.providerError.value).toContain('HTTPS');
    expect(store.providerConfig.value).toEqual({ mode: 'demo' });
    expect(store.instrumentContext()?.type).toBe('fdc3.instrument');

    const demo: MarketProviderConfig = { mode: 'demo' };
    expect(store.setProviderConfig(demo)).toEqual({ ok: true });
  });

  it('persists selected instrument across store re-instantiation', () => {
    const storage = new MemoryStorage();
    const store1 = new MarketsStore({
      storage,
      provider: new DemoMarketProvider({ now: () => FIXED_MS }),
    });
    expect(store1.selected.value).toBe(DEFAULT_WATCHLIST[0]);

    // User selects NVDA
    expect(store1.select('NVDA')).toBe(true);
    expect(store1.selected.value).toBe('NVDA');
    expect(storage.getItem(MARKET_SELECTED_STORAGE_KEY)).toBe('NVDA');

    // Reopen window / re-instantiate store
    const store2 = new MarketsStore({
      storage,
      provider: new DemoMarketProvider({ now: () => FIXED_MS }),
    });
    expect(store2.selected.value).toBe('NVDA');
    expect(store2.instrumentContext()).toMatchObject({
      id: { ticker: 'NVDA' },
    });
  });

  it('includes AI companies in default watchlist and rich profiles', async () => {
    expect(DEFAULT_WATCHLIST).toContain('OPENAI');
    expect(DEFAULT_WATCHLIST).toContain('PERPLEXITY');
    expect(DEFAULT_WATCHLIST).toContain('GOOGL');
    expect(DEFAULT_WATCHLIST).toContain('PLTR');
    expect(DEFAULT_WATCHLIST).toContain('NVDA');

    const provider = new DemoMarketProvider({ now: () => FIXED_MS });
    const openai = await provider.profile('OPENAI');
    expect(openai.profile?.name).toBe('OpenAI (Private)');
    expect(openai.profile?.sector).toBe('Artificial Intelligence');
    expect(openai.profile?.exchange).toBe('PRIVATE');

    const perplexity = await provider.profile('PERPLEXITY');
    expect(perplexity.profile?.name).toBe('Perplexity AI (Private)');
    expect(perplexity.profile?.sector).toBe('Artificial Intelligence');
    expect(perplexity.profile?.exchange).toBe('PRIVATE');

    const google = await provider.profile('GOOGL');
    expect(google.profile?.name).toContain('Alphabet');
    expect(google.profile?.sector).toBe('Technology');

    const quotes = await provider.quotes(['OPENAI', 'PERPLEXITY', 'GOOGL', 'NVDA']);
    expect(quotes.quotes.length).toBe(4);
    for (const q of quotes.quotes) {
      expect(q.price).toBeGreaterThan(0);
    }
  });

  it('creates and runs SignalMarketProvider with graceful demo fallback', async () => {
    const signalProvider = createMarketProvider({ mode: 'signal' }, { now: () => FIXED_MS });
    expect(signalProvider).toBeInstanceOf(SignalMarketProvider);
    expect(signalProvider.id).toBe('signal');

    const quotes = await signalProvider.quotes(['NVDA', 'OPENAI']);
    expect(quotes.quotes.length).toBe(2);
    expect(quotes.quotes[0]?.symbol).toBe('NVDA');
    expect(quotes.quotes[1]?.symbol).toBe('OPENAI');

    const profile = await signalProvider.profile('OPENAI');
    expect(profile.profile?.name).toBe('OpenAI (Private)');

    const status = await signalProvider.status();
    expect(status.provider).toBe('NAI SIGNAL');
  });
});
