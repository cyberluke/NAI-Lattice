/**
 * Markets data provider boundary.
 *
 * This is a bounded UI read path, not a market-data platform and not a durable
 * store. A provider returns quotes/candles/profile/news plus an explicit
 * provenance label. When no provider is configured the workspace uses a
 * deterministic local demo and says so on every surface.
 *
 * Provider contract (`nai.markets.v1`), all GET:
 *   {base}/status
 *   {base}/quotes?symbols=AAPL,MSFT
 *   {base}/candles?symbol=AAPL&range=1Y
 *   {base}/profile?symbol=AAPL
 *   {base}/news?symbol=AAPL&limit=10
 *
 * Every response is `{ schema: "nai.markets.v1", meta, ... }` where meta is
 * `{ provenance: "live" | "delayed", provider, asOfMs, detail? }`. The base URL
 * must be HTTPS or a same-origin absolute path; no embedded credentials.
 */

export type MarketProvenance = 'live' | 'delayed' | 'cached' | 'demo' | 'unavailable';

export type MarketRange = '1M' | '3M' | '6M' | '1Y';

export interface MarketDataMeta {
  provenance: MarketProvenance;
  provider: string;
  asOfMs: number;
  detail: string | null;
}

export interface MarketQuote {
  symbol: string;
  name: string;
  price: number;
  change: number;
  changePct: number;
  currency: string;
  volume: number | null;
  meta: MarketDataMeta;
}

export interface MarketCandle {
  /** UTC epoch ms at the start of the candle. */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number | null;
}

export interface CompanyProfile {
  symbol: string;
  name: string;
  exchange: string;
  sector: string;
  industry: string;
  description: string;
  marketCap: number | null;
  currency: string | null;
  meta: MarketDataMeta;
}

export interface NewsItem {
  id: string;
  title: string;
  source: string;
  url: string | null;
  publishedAtMs: number;
  summary: string | null;
  symbols: string[];
  meta: MarketDataMeta;
}

export interface QuoteResult {
  meta: MarketDataMeta;
  quotes: MarketQuote[];
  /** True when the provider returned a partial list. */
  partial?: boolean;
}

export interface CandleResult {
  meta: MarketDataMeta;
  candles: MarketCandle[];
}

export interface ProfileResult {
  meta: MarketDataMeta;
  profile: CompanyProfile | null;
}

export interface NewsResult {
  meta: MarketDataMeta;
  items: NewsItem[];
}

export interface MarketDataProvider {
  readonly id: string;
  status(): Promise<MarketDataMeta>;
  quotes(symbols: string[]): Promise<QuoteResult>;
  candles(symbol: string, range: MarketRange): Promise<CandleResult>;
  profile(symbol: string): Promise<ProfileResult>;
  news(symbol: string, limit: number): Promise<NewsResult>;
}

export type MarketProviderConfig =
  | { mode: 'demo' }
  | { mode: 'http'; baseUrl: string };

export const MARKET_PROVIDER_STORAGE_KEY = 'nai.lattice.markets.provider.v1';
export const DEFAULT_WATCHLIST = ['AAPL', 'MSFT', 'NVDA', 'SPY'] as const;

const DAY_MS = 86_400_000;
const MAX_SYMBOL_LENGTH = 32;
const MAX_BASE_URL_LENGTH = 2048;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function text(value: unknown, maxLength = 200): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

export function normalizeSymbol(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const symbol = raw.trim().toUpperCase().slice(0, MAX_SYMBOL_LENGTH);
  return /^[A-Z0-9][A-Z0-9._-]{0,31}$/.test(symbol) ? symbol : null;
}

export function isValidMarketRange(value: unknown): value is MarketRange {
  return value === '1M' || value === '3M' || value === '6M' || value === '1Y';
}

export function validateProviderBaseUrl(raw: unknown): { ok: true; baseUrl: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') return { ok: false, error: 'provider base URL must be a string' };
  const value = raw.trim();
  if (value.length === 0) return { ok: false, error: 'provider base URL is empty' };
  if (value.length > MAX_BASE_URL_LENGTH) return { ok: false, error: 'provider base URL is too long' };
  if (value.startsWith('/')) {
    if (value.startsWith('//')) return { ok: false, error: 'provider base URL must not be protocol-relative' };
    return { ok: true, baseUrl: value.replace(/\/+$/, '') };
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, error: 'provider base URL must be HTTPS or a same-origin path' };
  }
  if (url.protocol !== 'https:') {
    return { ok: false, error: 'provider base URL must use HTTPS (use a same-origin proxy for local HTTP providers)' };
  }
  if (url.username.length > 0 || url.password.length > 0) {
    return { ok: false, error: 'provider base URL must not embed credentials' };
  }
  return { ok: true, baseUrl: value.replace(/\/+$/, '') };
}

export function loadMarketProviderConfig(
  storage: Pick<Storage, 'getItem'> | null = defaultMarketStorage(),
): MarketProviderConfig {
  if (storage === null) return { mode: 'demo' };
  try {
    const raw = storage.getItem(MARKET_PROVIDER_STORAGE_KEY);
    if (raw === null) return { mode: 'demo' };
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return { mode: 'demo' };
    if (parsed['mode'] === 'http') {
      const checked = validateProviderBaseUrl(parsed['baseUrl']);
      return checked.ok ? { mode: 'http', baseUrl: checked.baseUrl } : { mode: 'demo' };
    }
    return { mode: 'demo' };
  } catch {
    return { mode: 'demo' };
  }
}

export function saveMarketProviderConfig(
  config: MarketProviderConfig,
  storage: Pick<Storage, 'setItem'> | null = defaultMarketStorage(),
): void {
  if (config.mode === 'http') {
    const checked = validateProviderBaseUrl(config.baseUrl);
    if (!checked.ok) throw new Error(checked.error);
  }
  if (storage === null) return;
  try {
    storage.setItem(
      MARKET_PROVIDER_STORAGE_KEY,
      JSON.stringify(config.mode === 'http' ? { mode: 'http', baseUrl: config.baseUrl } : { mode: 'demo' }),
    );
  } catch {
    // A profile storage failure must not break the workspace.
  }
}

function defaultMarketStorage(): Pick<Storage, 'getItem' | 'setItem'> | null {
  try {
    if (typeof window === 'undefined' || window.localStorage === undefined) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function demoMeta(provider: string, nowMs: number, detail: string | null = null): MarketDataMeta {
  return { provenance: 'demo', provider, asOfMs: nowMs, detail };
}

function hashString(value: string): number {
  let hash = 2_166_136_261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return hash >>> 0;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const DEMO_NAMES: Record<string, string> = {
  AAPL: 'Apple Inc. (demo)',
  MSFT: 'Microsoft Corp. (demo)',
  NVDA: 'NVIDIA Corp. (demo)',
  SPY: 'SPDR S&P 500 ETF (demo)',
};

const DEMO_SECTORS: Record<string, { sector: string; industry: string }> = {
  AAPL: { sector: 'Technology', industry: 'Consumer Electronics' },
  MSFT: { sector: 'Technology', industry: 'Software Infrastructure' },
  NVDA: { sector: 'Technology', industry: 'Semiconductors' },
  SPY: { sector: 'ETF', industry: 'Broad Market' },
};

/**
 * Deterministic local provider. It never reaches the network and labels every
 * value as `demo`; it exists so the workspace can be exercised honestly with
 * no configured provider.
 */
export class DemoMarketProvider implements MarketDataProvider {
  readonly id = 'demo';
  private readonly now: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? (() => Date.now());
  }

  async status(): Promise<MarketDataMeta> {
    return demoMeta(this.id, this.now(), 'no external market-data provider is configured');
  }

  async quotes(symbols: string[]): Promise<QuoteResult> {
    const nowMs = this.now();
    const meta = demoMeta(this.id, nowMs);
    const quotes = symbols
      .map((raw) => normalizeSymbol(raw))
      .filter((symbol): symbol is string => symbol !== null)
      .map((symbol) => {
        const candles = this.generateCandles(symbol, 8, nowMs);
        const last = candles.at(-1);
        const previous = candles.at(-2) ?? last;
        if (last === undefined || previous === undefined) return null;
        const change = Math.round((last.c - previous.c) * 100) / 100;
        const changePct = previous.c === 0 ? 0 : Math.round((change / previous.c) * 10_000) / 100;
        return {
          symbol,
          name: DEMO_NAMES[symbol] ?? `${symbol} (demo)`,
          price: last.c,
          change,
          changePct,
          currency: 'USD',
          volume: last.v,
          meta,
        } satisfies MarketQuote;
      })
      .filter((quote): quote is MarketQuote => quote !== null);
    return { meta, quotes, partial: quotes.length !== symbols.length };
  }

  async candles(symbol: string, range: MarketRange): Promise<CandleResult> {
    const normalized = normalizeSymbol(symbol) ?? symbol;
    const days = range === '1M' ? 22 : range === '3M' ? 66 : range === '6M' ? 132 : 260;
    return {
      meta: demoMeta(this.id, this.now(), `${range} synthetic daily candles`),
      candles: this.generateCandles(normalized, days, this.now()),
    };
  }

  async profile(symbol: string): Promise<ProfileResult> {
    const normalized = normalizeSymbol(symbol) ?? symbol;
    const meta = demoMeta(this.id, this.now());
    const candles = this.generateCandles(normalized, 8, this.now());
    const last = candles.at(-1)?.c ?? 0;
    const identity = DEMO_SECTORS[normalized] ?? { sector: 'Diversified', industry: 'Demo' };
    return {
      meta,
      profile: {
        symbol: normalized,
        name: DEMO_NAMES[normalized] ?? `${normalized} (demo)`,
        exchange: 'NAI DEMO',
        sector: identity.sector,
        industry: identity.industry,
        description: `Synthetic company profile generated locally for ${normalized}. No external provider is configured; do not use for investment decisions.`,
        marketCap: Math.round(last * 1_000_000_000),
        currency: 'USD',
        meta,
      },
    };
  }

  async news(symbol: string, limit: number): Promise<NewsResult> {
    const normalized = normalizeSymbol(symbol) ?? symbol;
    const meta = demoMeta(this.id, this.now());
    const count = Math.max(0, Math.min(20, Math.trunc(limit)));
    const base = this.now();
    const items: NewsItem[] = [];
    for (let index = 0; index < count; index += 1) {
      items.push({
        id: `demo-${normalized}-${index + 1}`,
        title: `Demo research note ${index + 1} for ${normalized} (synthetic)`,
        source: 'NAI demo',
        url: null,
        publishedAtMs: base - index * 3_600_000,
        summary:
          'Synthetic news item for UI and interop testing. It is not a real article and must not be presented as market information.',
        symbols: [normalized],
        meta,
      });
    }
    return { meta, items };
  }

  private generateCandles(symbol: string, days: number, nowMs: number): MarketCandle[] {
    const seed = hashString(symbol);
    const random = mulberry32(seed);
    const anchor = Math.floor(nowMs / DAY_MS) * DAY_MS;
    const base = 25 + (seed % 40_000) / 100;
    const drift = ((seed % 200) - 100) / 100_000;
    const volatility = 0.008 + ((seed >>> 8) % 30) / 1_000;
    const candles: MarketCandle[] = [];
    let previousClose = base;
    for (let index = days - 1; index >= 0; index -= 1) {
      const open = previousClose * (1 + (random() - 0.5) * volatility);
      const close = open * (1 + (random() - 0.5) * volatility + drift);
      const high = Math.max(open, close) * (1 + random() * (volatility / 2));
      const low = Math.min(open, close) * (1 - random() * (volatility / 2));
      const volume = Math.round(1_000_000 + random() * 9_000_000);
      const round = (value: number): number => Math.round(value * 100) / 100;
      candles.push({
        t: anchor - index * DAY_MS,
        o: round(open),
        h: round(high),
        l: round(low),
        c: round(close),
        v: volume,
      });
      previousClose = close;
    }
    return candles;
  }
}

interface CacheEntry {
  atMs: number;
  meta: MarketDataMeta;
  data: unknown;
}

/**
 * Optional HTTP provider. The response contract is explicit; a response without
 * a valid provenance meta is rejected rather than guessed. On failure the last
 * successful response is returned as `cached`, or `unavailable` if none exists.
 */
export class HttpMarketProvider implements MarketDataProvider {
  readonly id = 'http';
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch | null;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, CacheEntry>();

  constructor(
    config: { baseUrl: string; fetchImpl?: typeof fetch | null; timeoutMs?: number; cacheTtlMs?: number; now?: () => number },
  ) {
    const checked = validateProviderBaseUrl(config.baseUrl);
    if (!checked.ok) throw new Error(checked.error);
    this.baseUrl = checked.baseUrl;
    this.fetchImpl =
      config.fetchImpl ??
      (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
    this.timeoutMs = Math.max(500, config.timeoutMs ?? 8_000);
    this.cacheTtlMs = Math.max(0, config.cacheTtlMs ?? 60_000);
    this.now = config.now ?? (() => Date.now());
  }

  async status(): Promise<MarketDataMeta> {
    const response = await this.fetchSection('/status', {});
    if (!response.ok) return unavailable(this.id, this.now(), response.error);
    return response.meta;
  }

  async quotes(symbols: string[]): Promise<QuoteResult> {
    const normalized = symbols
      .map((symbol) => normalizeSymbol(symbol))
      .filter((symbol): symbol is string => symbol !== null);
    if (normalized.length === 0) {
      return { meta: unavailable(this.id, this.now(), 'no valid symbols'), quotes: [] };
    }
    const response = await this.fetchSection('/quotes', { symbols: normalized.join(',') });
    if (!response.ok) return { meta: unavailable(this.id, this.now(), response.error), quotes: [] };
    const raw = response.data;
    const items = isRecord(raw) && Array.isArray(raw['quotes']) ? raw['quotes'] : [];
    const quotes: MarketQuote[] = [];
    for (const item of items) {
      if (!isRecord(item)) continue;
      const symbol = normalizeSymbol(item['symbol']);
      const price = finiteNumber(item['price']);
      const change = finiteNumber(item['change']);
      const changePct = finiteNumber(item['changePct']);
      if (symbol === null || price === null || change === null || changePct === null) continue;
      quotes.push({
        symbol,
        name: text(item['name'], 200) || symbol,
        price,
        change,
        changePct,
        currency: text(item['currency'], 8) || 'USD',
        volume: finiteNumber(item['volume']),
        meta: response.meta,
      });
    }
    if (quotes.length === 0) {
      return {
        meta: unavailable(this.id, this.now(), 'provider returned no valid quotes'),
        quotes: [],
      };
    }
    return { meta: response.meta, quotes, partial: quotes.length !== normalized.length };
  }

  async candles(symbol: string, range: MarketRange): Promise<CandleResult> {
    const normalized = normalizeSymbol(symbol);
    if (normalized === null) {
      return { meta: unavailable(this.id, this.now(), 'invalid symbol'), candles: [] };
    }
    const response = await this.fetchSection('/candles', { symbol: normalized, range });
    if (!response.ok) return { meta: unavailable(this.id, this.now(), response.error), candles: [] };
    const raw = response.data;
    const items = isRecord(raw) && Array.isArray(raw['candles']) ? raw['candles'] : [];
    const candles: MarketCandle[] = [];
    for (const item of items) {
      if (!isRecord(item)) continue;
      const t = finiteNumber(item['t']);
      const o = finiteNumber(item['o']);
      const h = finiteNumber(item['h']);
      const l = finiteNumber(item['l']);
      const c = finiteNumber(item['c']);
      if (t === null || o === null || h === null || l === null || c === null) continue;
      candles.push({ t, o, h, l, c, v: finiteNumber(item['v']) });
    }
    if (candles.length === 0) {
      return {
        meta: unavailable(this.id, this.now(), 'provider returned no valid candles'),
        candles: [],
      };
    }
    return { meta: response.meta, candles };
  }

  async profile(symbol: string): Promise<ProfileResult> {
    const normalized = normalizeSymbol(symbol);
    if (normalized === null) return { meta: unavailable(this.id, this.now(), 'invalid symbol'), profile: null };
    const response = await this.fetchSection('/profile', { symbol: normalized });
    if (!response.ok) return { meta: unavailable(this.id, this.now(), response.error), profile: null };
    const raw = response.data;
    const record = isRecord(raw) && isRecord(raw['profile']) ? raw['profile'] : null;
    if (record === null) return { meta: response.meta, profile: null };
    return {
      meta: response.meta,
      profile: {
        symbol: normalizeSymbol(record['symbol']) ?? normalized,
        name: text(record['name'], 200) || normalized,
        exchange: text(record['exchange'], 80) || '—',
        sector: text(record['sector'], 120) || '—',
        industry: text(record['industry'], 120) || '—',
        description: text(record['description'], 2_000),
        marketCap: finiteNumber(record['marketCap']),
        currency: text(record['currency'], 8) || null,
        meta: response.meta,
      },
    };
  }

  async news(symbol: string, limit: number): Promise<NewsResult> {
    const normalized = normalizeSymbol(symbol);
    if (normalized === null) return { meta: unavailable(this.id, this.now(), 'invalid symbol'), items: [] };
    const count = Math.max(1, Math.min(50, Math.trunc(limit)));
    const response = await this.fetchSection('/news', { symbol: normalized, limit: String(count) });
    if (!response.ok) return { meta: unavailable(this.id, this.now(), response.error), items: [] };
    const raw = response.data;
    const records = isRecord(raw) && Array.isArray(raw['items']) ? raw['items'] : [];
    const items: NewsItem[] = [];
    for (const record of records) {
      if (!isRecord(record)) continue;
      const title = text(record['title'], 300);
      if (title.length === 0) continue;
      const publishedAtMs = finiteNumber(record['publishedAtMs']);
      if (publishedAtMs === null) continue;
      items.push({
        id: text(record['id'], 200) || `${normalized}-${publishedAtMs}`,
        title,
        source: text(record['source'], 120) || 'provider',
        url: text(record['url'], 2_048) || null,
        publishedAtMs,
        summary: text(record['summary'], 2_000) || null,
        symbols: Array.isArray(record['symbols'])
          ? record['symbols'].map((entry) => normalizeSymbol(entry)).filter((entry): entry is string => entry !== null)
          : [normalized],
        meta: response.meta,
      });
    }
    return { meta: response.meta, items };
  }

  private async fetchSection(
    path: string,
    params: Record<string, string>,
  ): Promise<{ ok: true; meta: MarketDataMeta; data: unknown } | { ok: false; error: string }> {
    if (this.fetchImpl === null) return { ok: false, error: 'fetch is unavailable in this runtime' };
    const key = `${path}?${new URLSearchParams(params).toString()}`;
    const cached = this.cache.get(key);
    if (cached !== undefined && this.now() - cached.atMs <= this.cacheTtlMs) {
      return { ok: true, meta: { ...cached.meta, provenance: 'cached', detail: 'served from the local read cache' }, data: cached.data };
    }
    let url: string;
    try {
      url = this.baseUrl.startsWith('/')
        ? `${this.baseUrl}${path}${params && Object.keys(params).length > 0 ? `?${new URLSearchParams(params).toString()}` : ''}`
        : `${this.baseUrl}${path}${Object.keys(params).length > 0 ? `?${new URLSearchParams(params).toString()}` : ''}`;
    } catch {
      return { ok: false, error: 'provider URL is invalid' };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        credentials: 'omit',
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload: unknown = await response.json();
      if (!isRecord(payload) || payload['schema'] !== 'nai.markets.v1') {
        throw new Error('provider response schema is not nai.markets.v1');
      }
      const meta = parseMeta(payload['meta'], this.id);
      if (meta === null) throw new Error('provider response has no valid live/delayed meta');
      this.cache.set(key, { atMs: this.now(), meta, data: payload });
      return { ok: true, meta, data: payload };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'provider request failed';
      if (cached !== undefined) {
        return {
          ok: true,
          meta: {
            ...cached.meta,
            provenance: 'cached',
            detail: `${message}; cached response from ${new Date(cached.atMs).toISOString()}`,
          },
          data: cached.data,
        };
      }
      return { ok: false, error: message };
    } finally {
      clearTimeout(timer);
    }
  }
}

function parseMeta(raw: unknown, fallbackProvider: string): MarketDataMeta | null {
  if (!isRecord(raw)) return null;
  const provenance = raw['provenance'];
  if (provenance !== 'live' && provenance !== 'delayed') return null;
  const asOfMs = finiteNumber(raw['asOfMs']);
  if (asOfMs === null) return null;
  return {
    provenance,
    provider: text(raw['provider'], 120) || fallbackProvider,
    asOfMs,
    detail: text(raw['detail'], 400) || null,
  };
}

function unavailable(provider: string, nowMs: number, detail: string): MarketDataMeta {
  return { provenance: 'unavailable', provider, asOfMs: nowMs, detail };
}

export function createMarketProvider(
  config: MarketProviderConfig,
  options: { fetchImpl?: typeof fetch | null; now?: () => number } = {},
): MarketDataProvider {
  if (config.mode === 'demo') {
    return new DemoMarketProvider(options.now !== undefined ? { now: options.now } : {});
  }
  return new HttpMarketProvider({
    baseUrl: config.baseUrl,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
}
