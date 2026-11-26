/**
 * Markets workspace state.
 *
 * One store is shared by the watchlist, chart, company, news and research
 * modules. It holds only a bounded read cache and a watchlist preference; it
 * never persists market history, never submits an order and never becomes a
 * second durable database. The selected instrument travels as the standard
 * FDC3 `fdc3.instrument` context.
 */

import { computed, ref, shallowRef, type ComputedRef, type Ref, type ShallowRef } from 'vue';
import {
  FDC3_CONTEXTS,
  type AppIdentifier,
  type Context,
  type ContextMetadata,
} from '../extensions/contracts';
import type { LatticeInteropHub } from '../interop/hub';
import { readInstrumentTicker } from '../interop/metadata';
import {
  DEFAULT_WATCHLIST,
  createMarketProvider,
  loadMarketProviderConfig,
  normalizeSymbol,
  saveMarketProviderConfig,
  type MarketDataMeta,
  type MarketDataProvider,
  type MarketProviderConfig,
  type MarketQuote,
  type QuoteResult,
} from './provider';

export const MARKET_WATCHLIST_STORAGE_KEY = 'nai.lattice.markets.watchlist.v1';
const MAX_WATCHLIST = 40;
const SELECTED_SOURCE: AppIdentifier = { appId: 'nai.lattice.markets-watchlist' };

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface MarketsStoreOptions {
  storage?: StorageLike | null;
  provider?: MarketDataProvider;
  providerConfig?: MarketProviderConfig;
  now?: () => number;
}

function defaultStorage(): StorageLike | null {
  try {
    if (typeof window === 'undefined' || window.localStorage === undefined) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function loadWatchlist(storage: StorageLike | null): string[] {
  if (storage === null) return [...DEFAULT_WATCHLIST];
  try {
    const raw = storage.getItem(MARKET_WATCHLIST_STORAGE_KEY);
    if (raw === null) return [...DEFAULT_WATCHLIST];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...DEFAULT_WATCHLIST];
    const seen = new Set<string>();
    const symbols: string[] = [];
    for (const entry of parsed) {
      const symbol = normalizeSymbol(entry);
      if (symbol === null || seen.has(symbol)) continue;
      seen.add(symbol);
      symbols.push(symbol);
      if (symbols.length >= MAX_WATCHLIST) break;
    }
    return symbols.length > 0 ? symbols : [...DEFAULT_WATCHLIST];
  } catch {
    return [...DEFAULT_WATCHLIST];
  }
}

export class MarketsStore {
  readonly watchlist: Ref<string[]>;
  readonly selected: Ref<string>;
  readonly selectedName: Ref<string | null> = ref(null);
  readonly providerConfig: Ref<MarketProviderConfig>;
  readonly provider: ShallowRef<MarketDataProvider>;
  readonly quotes: Ref<MarketQuote[]> = ref([]);
  readonly quotesMeta: Ref<MarketDataMeta | null> = ref(null);
  readonly loading = ref(false);
  readonly lastError = ref<string | null>(null);
  readonly providerError = ref<string | null>(null);
  readonly selectionMeta: Ref<ContextMetadata | null> = ref(null);
  readonly selectionSource: Ref<AppIdentifier | null> = ref(null);
  readonly selectedQuote: ComputedRef<MarketQuote | null> = computed(
    () => this.quotes.value.find((quote) => quote.symbol === this.selected.value) ?? null,
  );
  readonly selectionTraceId: ComputedRef<string | null> = computed(
    () => this.selectionMeta.value?.traceId ?? null,
  );

  private readonly storage: StorageLike | null;
  private readonly now: () => number;
  private hub: LatticeInteropHub | null = null;
  private unsubscribeContext: (() => void) | null = null;
  private refreshToken = 0;

  constructor(options: MarketsStoreOptions = {}) {
    this.storage = options.storage !== undefined ? options.storage : defaultStorage();
    this.watchlist = ref(loadWatchlist(this.storage));
    this.selected = ref(this.watchlist.value[0] ?? 'AAPL');
    this.providerConfig = ref(options.providerConfig ?? loadMarketProviderConfig(this.storage));
    this.provider = shallowRef(
      options.provider ??
        createMarketProvider(this.providerConfig.value, options.now !== undefined ? { now: options.now } : {}),
    );
    this.now = options.now ?? (() => Date.now());
  }

  /** Subscribes to the standard instrument context. Called once by App.vue. */
  attach(hub: LatticeInteropHub): void {
    this.detach();
    this.hub = hub;
    this.unsubscribeContext = hub.addContextListener(FDC3_CONTEXTS.instrument, (context, metadata) => {
      this.selectFromContext(context, metadata ?? null);
    });
  }

  detach(): void {
    this.unsubscribeContext?.();
    this.unsubscribeContext = null;
    this.hub = null;
  }

  async ensureLoaded(): Promise<void> {
    if (this.quotes.value.length > 0 || this.loading.value) return;
    await this.refresh();
  }

  async refresh(): Promise<void> {
    const token = ++this.refreshToken;
    this.loading.value = true;
    try {
      const result: QuoteResult = await this.provider.value.quotes(this.watchlist.value);
      if (token !== this.refreshToken) return;
      this.quotes.value = result.quotes;
      this.quotesMeta.value = result.meta;
      this.lastError.value =
        result.meta.provenance === 'unavailable' ? result.meta.detail ?? 'provider unavailable' : null;
      const selected = result.quotes.find((quote) => quote.symbol === this.selected.value);
      if (selected !== undefined) this.selectedName.value = selected.name;
    } catch (error) {
      if (token !== this.refreshToken) return;
      this.quotes.value = [];
      this.quotesMeta.value = { provenance: 'unavailable', provider: this.provider.value.id, asOfMs: this.now(), detail: error instanceof Error ? error.message : 'provider failed' };
      this.lastError.value = this.quotesMeta.value.detail;
    } finally {
      if (token === this.refreshToken) this.loading.value = false;
    }
  }

  /**
   * Selects an instrument. With `broadcast !== false`, publishes the standard
   * `fdc3.instrument` context so every linked module (and an external agent)
   * receives the same selection.
   */
  select(symbol: string, options: { broadcast?: boolean; source?: AppIdentifier } = {}): boolean {
    const normalized = normalizeSymbol(symbol);
    if (normalized === null) return false;
    this.selected.value = normalized;
    const quote = this.quotes.value.find((entry) => entry.symbol === normalized);
    this.selectedName.value = quote?.name ?? null;
    if (options.broadcast !== false && this.hub !== null) {
      const context: Context = {
        type: FDC3_CONTEXTS.instrument,
        id: { ticker: normalized },
        ...(quote?.name !== undefined ? { name: quote.name } : {}),
      };
      try {
        this.hub.broadcast(context, {
          origin: 'shell',
          source: options.source ?? SELECTED_SOURCE,
        });
      } catch {
        // A malformed selection must not break the panel.
      }
    }
    return true;
  }

  /**
   * Applies an inbound `fdc3.instrument` context without re-broadcasting it.
   * Metadata is retained for the N-Pilot snapshot and the Interop Inspector.
   */
  selectFromContext(context: Context, metadata: ContextMetadata | null = null): boolean {
    const ticker = readInstrumentTicker(context);
    if (ticker === null) return false;
    const normalized = normalizeSymbol(ticker);
    if (normalized === null) return false;
    this.selected.value = normalized;
    const contextName = typeof context['name'] === 'string' ? context['name'].trim() : '';
    this.selectedName.value =
      contextName.length > 0
        ? contextName.slice(0, 200)
        : this.quotes.value.find((quote) => quote.symbol === normalized)?.name ?? null;
    this.selectionMeta.value = metadata;
    this.selectionSource.value = metadata?.source ?? null;
    return true;
  }

  /** Current selection as a standard FDC3 context (null when nothing is selected). */
  instrumentContext(): Context | null {
    if (this.selected.value.length === 0) return null;
    return {
      type: FDC3_CONTEXTS.instrument,
      id: { ticker: this.selected.value },
      ...(this.selectedName.value !== null ? { name: this.selectedName.value } : {}),
    };
  }

  addSymbol(raw: string): boolean {
    const symbol = normalizeSymbol(raw);
    if (symbol === null) return false;
    if (this.watchlist.value.includes(symbol)) {
      this.select(symbol);
      return true;
    }
    if (this.watchlist.value.length >= MAX_WATCHLIST) return false;
    this.watchlist.value = [...this.watchlist.value, symbol];
    this.persistWatchlist();
    void this.refresh();
    return true;
  }

  removeSymbol(raw: string): boolean {
    const symbol = normalizeSymbol(raw);
    if (symbol === null) return false;
    const next = this.watchlist.value.filter((entry) => entry !== symbol);
    if (next.length === this.watchlist.value.length) return false;
    this.watchlist.value = next;
    this.persistWatchlist();
    if (this.selected.value === symbol) {
      if (next.length > 0) {
        this.select(next[0] ?? '', { broadcast: false });
      } else {
        this.selected.value = '';
        this.selectedName.value = null;
      }
    }
    void this.refresh();
    return true;
  }

  /**
   * Applies a provider configuration. An invalid HTTP base URL is rejected
   * without silently reverting to demo; the UI shows the reason.
   */
  setProviderConfig(config: MarketProviderConfig): { ok: true } | { ok: false; error: string } {
    try {
      const provider = createMarketProvider(config, { now: this.now });
      saveMarketProviderConfig(config, this.storage);
      this.providerConfig.value = config;
      this.provider.value = provider;
      this.providerError.value = null;
      this.quotes.value = [];
      this.quotesMeta.value = null;
      void this.refresh();
      return { ok: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'provider configuration failed';
      this.providerError.value = message;
      return { ok: false, error: message };
    }
  }

  dispose(): void {
    this.detach();
    this.refreshToken += 1;
  }

  private persistWatchlist(): void {
    if (this.storage === null) return;
    try {
      this.storage.setItem(MARKET_WATCHLIST_STORAGE_KEY, JSON.stringify(this.watchlist.value));
    } catch {
      // Storage is a preference, not a contract; ignore quota failures.
    }
  }
}
