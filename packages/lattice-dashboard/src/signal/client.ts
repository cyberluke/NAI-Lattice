/**
 * Same-origin client for the host's NAI SIGNAL adapter.
 *
 * The browser never talks to `web.nanotrik.ai` directly. The native host owns
 * the HTTPS call, credentials, allowlist, retry policy, cache and ledger
 * evidence. This client is the bounded UI-side half:
 *
 * * JSON requests with a cancellation key (a newer instrument selection aborts
 *   the previous request instead of letting it overwrite the active view);
 * * NDJSON stream parsing with line/size/event bounds and bounded reconnection;
 * * translation events are kept separate from their original-language items so
 *   the UI can show both and label provenance honestly;
 * * cache/stale metadata comes from the host response headers, never guessed.
 */

export type SignalLanguage = 'cs' | 'en';

export type SignalEndpoint =
  | 'health'
  | 'search'
  | 'search/stream'
  | 'discover'
  | 'trends'
  | 'mesh'
  | 'mesh/field'
  | 'mesh/connections'
  | 'mesh/analytics'
  | 'mesh/relation'
  | 'mesh/document'
  | 'mesh/observations'
  | 'status';

export interface SignalMeta {
  endpoint: string | null;
  cached: boolean;
  stale: boolean;
  fetchedAtUnixMs: number | null;
  expiresAtUnixMs: number | null;
  ageMs: number | null;
  latencyMs: number | null;
  attempts: number | null;
  bytes: number | null;
  snapshotId: string | null;
  remoteGeneratedAtUnixMs: number | null;
  remoteProcessingMs: number | null;
  language: string | null;
  traceId: string | null;
  error: string | null;
}

export interface SignalResult<T> {
  data: T;
  meta: SignalMeta;
}

export interface SignalStatus {
  schema?: string;
  service?: string;
  baseUrl?: string;
  host?: string;
  available?: boolean;
  reason?: string;
  language?: string;
  languageLabel?: string;
  authConfigured?: boolean;
  timeoutMs?: number;
  cacheTtlMs?: number;
  endpoints?: string[];
  pinnedEvidence?: { directoryConfigured?: boolean; count?: number };
  renderer?: {
    schema?: string;
    service?: string;
    releaseId?: string;
    semanticHash?: string | null;
    renderer?: { id?: string; version?: string; contract?: string };
    files?: Array<{ name: string; bytes: number; sha256: string; role: string; url: string }>;
    available?: boolean;
    error?: string;
  };
  health?: Record<string, unknown> | null;
  meta?: Partial<SignalMeta> & { reason?: string };
}

export interface SignalTranslation {
  title?: string;
  content?: string;
}

export interface SignalSearchModule {
  key: string;
  module: unknown;
}

export interface SignalSearchSummary {
  ok: boolean;
  cancelled: boolean;
  complete: boolean;
  truncated: boolean;
  reconnects: number;
  bytes: number;
  events: number;
  modules: Record<string, unknown>;
  translations: Record<string, Record<string, SignalTranslation>>;
  order: string[];
  layout: Record<string, unknown> | null;
  timing: Record<string, unknown> | null;
  meta: SignalMeta;
  error: string | null;
}

export interface SignalRequestOptions {
  /** Aborts the previous request using the same key. */
  key?: string;
  investigationId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface SignalCollectOptions extends SignalRequestOptions {
  language?: SignalLanguage;
  page?: number;
  maxEvents?: number;
  maxBytes?: number;
  maxLineBytes?: number;
  reconnectAttempts?: number;
  reconnectDelayMs?: number;
  onEvent?: (event: Record<string, unknown>) => void;
}

export class SignalError extends Error {
  readonly status: number | null;
  readonly code: string;
  readonly meta: SignalMeta | null;

  constructor(message: string, status: number | null, code: string, meta: SignalMeta | null) {
    super(message);
    this.name = 'SignalError';
    this.status = status;
    this.code = code;
    this.meta = meta;
  }
}

export class SignalCancelledError extends SignalError {
  constructor(message = 'SIGNAL request was superseded or cancelled') {
    super(message, null, 'cancelled', null);
    this.name = 'SignalCancelledError';
  }
}

export class SignalTimeoutError extends SignalError {
  constructor(message = 'SIGNAL request timed out') {
    super(message, null, 'timeout', null);
    this.name = 'SignalTimeoutError';
  }
}

interface ActiveRequest {
  controller: AbortController;
  superseded: boolean;
}

export interface SignalClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch | null;
  now?: () => number;
  streamTimeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_STREAM_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_EVENTS = 400;
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_LINE_BYTES = 256 * 1024;
const DEFAULT_RECONNECT_ATTEMPTS = 2;
const DEFAULT_RECONNECT_DELAY_MS = 400;
const MAX_PARAM_LENGTH = 2_048;

function emptyMeta(): SignalMeta {
  return {
    endpoint: null,
    cached: false,
    stale: false,
    fetchedAtUnixMs: null,
    expiresAtUnixMs: null,
    ageMs: null,
    latencyMs: null,
    attempts: null,
    bytes: null,
    snapshotId: null,
    remoteGeneratedAtUnixMs: null,
    remoteProcessingMs: null,
    language: null,
    traceId: null,
    error: null,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readNumber(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parseMetaHeader(raw: string | null, response: Response): SignalMeta {
  const meta = emptyMeta();
  if (raw !== null) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isRecord(parsed)) {
        meta.endpoint = readString(parsed, 'endpoint');
        meta.cached = parsed['cached'] === true;
        meta.stale = parsed['stale'] === true;
        meta.fetchedAtUnixMs = readNumber(parsed, 'fetchedAtUnixMs');
        meta.expiresAtUnixMs = readNumber(parsed, 'expiresAtUnixMs');
        meta.ageMs = readNumber(parsed, 'ageMs');
        meta.latencyMs = readNumber(parsed, 'latencyMs');
        meta.attempts = readNumber(parsed, 'attempts');
        meta.bytes = readNumber(parsed, 'bytes');
        meta.snapshotId = readString(parsed, 'snapshotId');
        meta.remoteGeneratedAtUnixMs = readNumber(parsed, 'remoteGeneratedAtUnixMs');
        meta.remoteProcessingMs = readNumber(parsed, 'remoteProcessingMs');
        meta.language = readString(parsed, 'language');
        meta.traceId = readString(parsed, 'traceId');
        meta.error = readString(parsed, 'error');
      }
    } catch {
      // A malformed metadata header is a host defect, not usable evidence.
    }
  }
  meta.endpoint = meta.endpoint ?? response.headers.get('x-nai-signal-endpoint');
  meta.traceId = meta.traceId ?? response.headers.get('x-nai-signal-trace');
  meta.cached = meta.cached || response.headers.get('x-nai-signal-cache') === 'hit';
  meta.stale = meta.stale || response.headers.get('x-nai-signal-stale') === '1';
  meta.language = meta.language ?? response.headers.get('x-nai-signal-language');
  return meta;
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof DOMException && error.name === 'AbortError'
  ) || (error instanceof Error && error.name === 'AbortError');
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => globalThis.setTimeout(resolve, ms));
}

function text(value: unknown, max = MAX_PARAM_LENGTH): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 && trimmed.length <= max ? trimmed : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return null;
}

export class SignalClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch | null;
  private readonly now: () => number;
  private readonly streamTimeoutMs: number;
  private readonly active = new Map<string, ActiveRequest>();
  private statusCache: { at: number; value: SignalStatus } | null = null;

  constructor(options: SignalClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
    this.fetchImpl =
      options.fetchImpl === null
        ? null
        : options.fetchImpl ??
          (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
    this.now = options.now ?? (() => Date.now());
    this.streamTimeoutMs = options.streamTimeoutMs ?? DEFAULT_STREAM_TIMEOUT_MS;
  }

  buildUrl(
    endpoint: SignalEndpoint,
    params: Record<string, unknown> = {},
    investigationId?: string,
  ): string {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (key === 'investigation') continue;
      const encoded = text(value);
      if (encoded !== null) search.set(key, encoded);
    }
    if (investigationId !== undefined && investigationId.trim().length > 0) {
      search.set('investigation', investigationId.trim());
    }
    const query = search.toString();
    return `${this.baseUrl}/lattice/api/signal/${endpoint}${query.length > 0 ? `?${query}` : ''}`;
  }

  private begin(key?: string): ActiveRequest {
    if (key !== undefined) {
      const previous = this.active.get(key);
      if (previous !== undefined) {
        previous.superseded = true;
        previous.controller.abort();
      }
    }
    const record: ActiveRequest = { controller: new AbortController(), superseded: false };
    if (key !== undefined) this.active.set(key, record);
    return record;
  }

  private end(key: string | undefined, record: ActiveRequest): void {
    if (key !== undefined && this.active.get(key) === record) this.active.delete(key);
  }

  cancel(key: string): void {
    const record = this.active.get(key);
    if (record !== undefined) {
      record.superseded = true;
      record.controller.abort();
      this.active.delete(key);
    }
  }

  cancelAll(): void {
    for (const record of this.active.values()) {
      record.superseded = true;
      record.controller.abort();
    }
    this.active.clear();
  }

  async request<T>(
    endpoint: SignalEndpoint,
    params: Record<string, unknown> = {},
    options: SignalRequestOptions = {},
  ): Promise<SignalResult<T>> {
    if (this.fetchImpl === null) {
      throw new SignalError('fetch is unavailable in this runtime', null, 'unavailable', null);
    }
    const record = this.begin(options.key);
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let timedOut = false;
    const timer = globalThis.setTimeout(() => {
      timedOut = true;
      record.controller.abort();
    }, Math.max(1_000, timeoutMs));
    const onExternalAbort = (): void => {
      record.superseded = true;
      record.controller.abort();
    };
    options.signal?.addEventListener('abort', onExternalAbort, { once: true });
    try {
      const response = await this.fetchImpl(
        this.buildUrl(endpoint, params, options.investigationId),
        {
          method: 'GET',
          headers: { Accept: 'application/json' },
          cache: 'no-store',
          credentials: 'same-origin',
          signal: record.controller.signal,
        },
      );
      const meta = parseMetaHeader(response.headers.get('x-nai-signal-meta'), response);
      if (!response.ok) {
        let detail = `SIGNAL ${endpoint} failed: HTTP ${response.status}`;
        let code = `http_${response.status}`;
        try {
          const payload: unknown = await response.json();
          if (isRecord(payload)) {
            if (typeof payload['error'] === 'string') detail = payload['error'];
            if (typeof payload['code'] === 'string') code = payload['code'];
          }
        } catch {
          // Keep the status-derived message.
        }
        throw new SignalError(detail, response.status, code, meta);
      }
      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        throw new SignalError('SIGNAL returned malformed JSON', response.status, 'malformed_json', meta);
      }
      return { data: payload as T, meta };
    } catch (error) {
      if (error instanceof SignalError) throw error;
      if (isAbortError(error)) {
        if (timedOut) throw new SignalTimeoutError();
        if (record.superseded) throw new SignalCancelledError();
      }
      throw new SignalError(
        error instanceof Error ? error.message : 'SIGNAL request failed',
        null,
        'transport',
        null,
      );
    } finally {
      globalThis.clearTimeout(timer);
      options.signal?.removeEventListener('abort', onExternalAbort);
      this.end(options.key, record);
    }
  }

  async status(): Promise<SignalStatus> {
    if (this.statusCache !== null && this.now() - this.statusCache.at < 10_000) {
      return this.statusCache.value;
    }
    if (this.fetchImpl === null) throw new SignalError('fetch is unavailable', null, 'unavailable', null);
    const response = await this.fetchImpl(`${this.baseUrl}/lattice/api/signal/status`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      credentials: 'same-origin',
    });
    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    const value: SignalStatus = isRecord(payload) ? (payload as SignalStatus) : {};
    if (value.available === undefined) value.available = response.ok;
    this.statusCache = { at: this.now(), value };
    return value;
  }

  /**
   * Collects one search from the NDJSON stream. Reconnects only when the
   * server closed before a `done` event; merges are idempotent by module key
   * and item URL. Every event is yielded to `onEvent` immediately for the
   * progressive renderer, then the final summary is returned.
   */
  async search(
    query: string,
    options: SignalCollectOptions = {},
  ): Promise<SignalSearchSummary> {
    const maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    const maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    const attempts = (options.reconnectAttempts ?? DEFAULT_RECONNECT_ATTEMPTS) + 1;
    const summary: SignalSearchSummary = {
      ok: false,
      cancelled: false,
      complete: false,
      truncated: false,
      reconnects: 0,
      bytes: 0,
      events: 0,
      modules: {},
      translations: {},
      order: [],
      layout: null,
      timing: null,
      meta: emptyMeta(),
      error: null,
    };
    if (this.fetchImpl === null) {
      summary.error = 'fetch is unavailable in this runtime';
      return summary;
    }
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (attempt > 0) {
        summary.reconnects += 1;
        await delay((options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS) * 2 ** (attempt - 1));
      }
      try {
        const result = await this.readSearchOnce(query, options, maxEvents, maxBytes, maxLineBytes, summary);
        summary.meta = result.meta;
        summary.bytes = Math.max(summary.bytes, result.bytes);
        if (result.done) {
          summary.complete = true;
          summary.ok = true;
          return summary;
        }
        if (result.truncated) {
          summary.truncated = true;
          summary.ok = true;
          return summary;
        }
        summary.error = 'stream ended before done';
      } catch (error) {
        if (error instanceof SignalCancelledError || error instanceof SignalTimeoutError) {
          summary.cancelled = error instanceof SignalCancelledError;
          summary.error = error.message;
          return summary;
        }
        summary.error = error instanceof Error ? error.message : 'SIGNAL stream failed';
        if (attempt + 1 >= attempts) return summary;
      }
    }
    return summary;
  }

  private async readSearchOnce(
    query: string,
    options: SignalCollectOptions,
    maxEvents: number,
    maxBytes: number,
    maxLineBytes: number,
    summary: SignalSearchSummary,
  ): Promise<{ done: boolean; truncated: boolean; bytes: number; meta: SignalMeta }> {
    if (this.fetchImpl === null) throw new SignalError('fetch is unavailable', null, 'unavailable', null);
    const record = this.begin(options.key);
    const timeoutMs = options.timeoutMs ?? this.streamTimeoutMs;
    let timedOut = false;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const armIdle = (): void => {
      if (idleTimer !== null) globalThis.clearTimeout(idleTimer);
      idleTimer = globalThis.setTimeout(() => {
        timedOut = true;
        record.controller.abort();
      }, Math.max(1_000, timeoutMs));
    };
    armIdle();
    const onExternalAbort = (): void => {
      record.superseded = true;
      record.controller.abort();
    };
    options.signal?.addEventListener('abort', onExternalAbort, { once: true });
    try {
      const response = await this.fetchImpl(
        this.buildUrl(
          'search/stream',
          { q: query, lang: options.language ?? 'en', page: options.page ?? 1 },
          options.investigationId,
        ),
        {
          method: 'GET',
          headers: { Accept: 'application/x-ndjson' },
          cache: 'no-store',
          credentials: 'same-origin',
          signal: record.controller.signal,
        },
      );
      const meta = parseMetaHeader(response.headers.get('x-nai-signal-meta'), response);
      if (!response.ok || response.body === null) {
        throw new SignalError(
          `SIGNAL search stream failed: HTTP ${response.status}`,
          response.status,
          `http_${response.status}`,
          meta,
        );
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let bytes = 0;
      let events = 0;
      let done = false;
      let truncated = false;
      while (!done) {
        const chunk = await reader.read();
        armIdle();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > maxBytes) {
          truncated = true;
          await reader.cancel().catch(() => undefined);
          break;
        }
        buffer += decoder.decode(chunk.value, { stream: true });
        if (buffer.length > maxLineBytes && !buffer.includes('\n')) {
          truncated = true;
          await reader.cancel().catch(() => undefined);
          break;
        }
        let newline = buffer.indexOf('\n');
        while (newline >= 0) {
          const line = buffer.slice(0, newline).replace(/\r$/, '');
          buffer = buffer.slice(newline + 1);
          if (line.length > 0) {
            if (line.length > maxLineBytes) {
              truncated = true;
              await reader.cancel().catch(() => undefined);
              break;
            }
            let event: unknown;
            try {
              event = JSON.parse(line);
            } catch {
              throw new SignalError('SIGNAL returned invalid NDJSON', null, 'invalid_ndjson', meta);
            }
            if (isRecord(event)) {
              events += 1;
              summary.events += 1;
              this.applyEvent(event, summary);
              options.onEvent?.(event);
              if (event['type'] === 'done') {
                done = true;
                summary.timing = isRecord(event['timing'])
                  ? (event['timing'] as Record<string, unknown>)
                  : summary.timing;
                break;
              }
              if (events >= maxEvents) {
                truncated = true;
                await reader.cancel().catch(() => undefined);
                break;
              }
            }
          }
          if (truncated || done) break;
          newline = buffer.indexOf('\n');
        }
        if (truncated || done) break;
      }
      if (!truncated && !done && buffer.trim().length > 0) {
        // A final line without a newline is still a valid JSON object.
        try {
          const event: unknown = JSON.parse(buffer.trim());
          if (isRecord(event)) {
            summary.events += 1;
            this.applyEvent(event, summary);
            options.onEvent?.(event);
            if (event['type'] === 'done') done = true;
          }
        } catch {
          throw new SignalError('SIGNAL returned invalid final NDJSON', null, 'invalid_ndjson', meta);
        }
      }
      return { done, truncated, bytes, meta };
    } catch (error) {
      if (error instanceof SignalError) throw error;
      if (isAbortError(error)) {
        if (timedOut) throw new SignalTimeoutError();
        if (record.superseded) throw new SignalCancelledError();
      }
      throw new SignalError(
        error instanceof Error ? error.message : 'SIGNAL stream failed',
        null,
        'transport',
        null,
      );
    } finally {
      if (idleTimer !== null) globalThis.clearTimeout(idleTimer);
      options.signal?.removeEventListener('abort', onExternalAbort);
      this.end(options.key, record);
    }
  }

  private applyEvent(event: Record<string, unknown>, summary: SignalSearchSummary): void {
    const type = typeof event['type'] === 'string' ? event['type'] : '';
    if (type === 'module') {
      const key = typeof event['key'] === 'string' ? event['key'] : '';
      if (key.length > 0) {
        summary.modules[key] = event['module'];
        if (!summary.order.includes(key)) summary.order.push(key);
      }
      return;
    }
    if (type === 'translate') {
      const key = typeof event['key'] === 'string' ? event['key'] : '';
      const items = event['items'];
      if (key.length > 0 && isRecord(items)) {
        const bucket: Record<string, SignalTranslation> = {};
        for (const [url, value] of Object.entries(items)) {
          if (!isRecord(value)) continue;
          bucket[url] = {
            ...(typeof value['title'] === 'string' ? { title: value['title'] } : {}),
            ...(typeof value['content'] === 'string' ? { content: value['content'] } : {}),
          };
        }
        summary.translations[key] = { ...(summary.translations[key] ?? {}), ...bucket };
      }
      return;
    }
    if (type === 'layout') {
      const layout = event['layout'];
      if (isRecord(layout)) summary.layout = layout;
      const order = event['order'];
      if (Array.isArray(order)) {
        summary.order = order.filter((entry): entry is string => typeof entry === 'string');
      }
      return;
    }
    if (type === 'done') {
      const order = event['order'];
      if (Array.isArray(order)) {
        summary.order = order.filter((entry): entry is string => typeof entry === 'string');
      }
      if (isRecord(event['timing'])) summary.timing = event['timing'] as Record<string, unknown>;
    }
  }

  async pin(request: Record<string, unknown>, options: SignalRequestOptions = {}): Promise<unknown> {
    if (this.fetchImpl === null) throw new SignalError('fetch is unavailable', null, 'unavailable', null);
    const record = this.begin(options.key);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/lattice/api/signal/pin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        cache: 'no-store',
        credentials: 'same-origin',
        body: JSON.stringify(request),
        signal: record.controller.signal,
      });
      let payload: unknown = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (!response.ok) {
        const message =
          isRecord(payload) && typeof payload['error'] === 'string'
            ? payload['error']
            : `SIGNAL pin failed: HTTP ${response.status}`;
        throw new SignalError(message, response.status, `http_${response.status}`, null);
      }
      return payload;
    } catch (error) {
      if (error instanceof SignalError) throw error;
      if (isAbortError(error) && record.superseded) throw new SignalCancelledError();
      throw new SignalError(
        error instanceof Error ? error.message : 'SIGNAL pin failed',
        null,
        'transport',
        null,
      );
    } finally {
      this.end(options.key, record);
    }
  }

  async pins(): Promise<unknown> {
    if (this.fetchImpl === null) throw new SignalError('fetch is unavailable', null, 'unavailable', null);
    const response = await this.fetchImpl(`${this.baseUrl}/lattice/api/signal/pins`, {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      credentials: 'same-origin',
    });
    if (!response.ok) {
      throw new SignalError(`SIGNAL pins failed: HTTP ${response.status}`, response.status, `http_${response.status}`, null);
    }
    return response.json();
  }

  /** Compatibility helper for modules that need one bounded search page. */
  async searchOnce(query: string, language: SignalLanguage = 'en'): Promise<SignalSearchSummary> {
    return this.search(query, { language, reconnectAttempts: 0 });
  }
}
