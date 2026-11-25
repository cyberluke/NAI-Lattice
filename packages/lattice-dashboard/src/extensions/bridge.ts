/**
 * Capability-gated parent side of the sandboxed module protocol.
 *
 * The iframe has an opaque origin (`sandbox="allow-scripts"`), no inherited
 * host privileges and a CSP that forbids network egress. Everything it needs
 * is requested over this bridge: live/historical telemetry, FDC3 contexts and
 * intents, the shared investigation window, configuration and module launch.
 *
 * Message acceptance is deliberately strict:
 * * only the exact frame window (`event.source`) is trusted;
 * * protocol version, method allowlist and payload bounds are checked;
 * * the manifest's declared capabilities and FDC3 names are enforced.
 */

import type { LogRecord } from '../telemetry/types';
import type { TickerPublicHost, TickerPublicState } from '../ticker/public';
import { LOG_LEVELS } from '../telemetry/types';
import type { QueryClient } from '../query/client';
import type { LatticeInteropHub } from '../interop/hub';
import type { Context } from './contracts';
import { LATTICE_CONTEXTS, isValidContextType, isValidIntentName, validateContext } from './contracts';
import type { ExtensionManifest } from './manifest';
import { validateModuleConfig } from './manifest';
import {
  MAX_TELEMETRY_BATCH,
  MAX_TELEMETRY_ROWS,
  capabilityForMethod,
  parseModuleMessage,
  type DirectoryResult,
  type HostToModuleMessage,
  type ModuleToHostMessage,
  type ModuleRequestMethod,
  type RaiseIntentParams,
  type TelemetryFilter,
  type TelemetryQueryParams,
  type TelemetryRecentParams,
  type TimeRangeParams,
} from './protocol';
import type { ExtensionTelemetryBus } from './telemetry-bus';
import { matchesTelemetryFilter } from './telemetry-bus';

export type ExtensionRuntimeStatus = 'booting' | 'ready' | 'degraded' | 'failed' | 'closed';

export interface ExtensionRuntimeState {
  status: ExtensionRuntimeStatus;
  detail: string | null;
}

export interface ExtensionBridgeOptions {
  frameWindow: Window;
  hostWindow: Window;
  instanceId: string;
  manifest: ExtensionManifest;
  config: Record<string, unknown>;
  hub: LatticeInteropHub;
  telemetry: ExtensionTelemetryBus;
  queryClient: QueryClient;
  ticker: TickerPublicHost;
  onConfigSaved: (config: Record<string, unknown>) => void;
  onOpenModule: (moduleId: string) => void;
  onState: (state: ExtensionRuntimeState) => void;
}

class BridgeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
  }
}

interface Subscription {
  id: string;
  filter: TelemetryFilter;
  lastSequence: number;
  queue: LogRecord[];
  dropped: number;
}

const FLUSH_MS = 200;
const MAX_QUEUED_PER_SUBSCRIPTION = 1_000;
const MAX_FILTER_TEXT = 200;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function parseFilter(raw: unknown): TelemetryFilter {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) throw new BridgeError('invalid_params', 'filter must be an object');
  const filter: TelemetryFilter = {};
  const component = raw['component'];
  if (component !== undefined) {
    if (typeof component !== 'string' || component.length > MAX_FILTER_TEXT) {
      throw new BridgeError('invalid_params', 'filter.component must be a short string');
    }
    if (component.length > 0) filter.component = component;
  }
  const level = raw['level'];
  if (level !== undefined) {
    if (typeof level !== 'string' || (level.length > 0 && !(LOG_LEVELS as readonly string[]).includes(level))) {
      throw new BridgeError('invalid_params', `filter.level must be one of ${LOG_LEVELS.join(', ')}`);
    }
    if (level.length > 0) filter.level = level;
  }
  const q = raw['q'];
  if (q !== undefined) {
    if (typeof q !== 'string' || q.length > MAX_FILTER_TEXT) {
      throw new BridgeError('invalid_params', 'filter.q must be a short string');
    }
    if (q.length > 0) filter.q = q;
  }
  return filter;
}

function parseRecent(params: unknown): Required<Pick<TelemetryRecentParams, 'limit'>> & { filter: TelemetryFilter } {
  if (params !== undefined && !isRecord(params)) {
    throw new BridgeError('invalid_params', 'recent params must be an object');
  }
  const raw = isRecord(params) ? params : {};
  return {
    limit: clampInt(raw['limit'], 1, 2_000, 200),
    filter: parseFilter(raw['filter']),
  };
}

function parseQuery(params: unknown): Required<TelemetryQueryParams> & { filter: TelemetryFilter } {
  if (!isRecord(params)) throw new BridgeError('invalid_params', 'query params must be an object');
  const sinceMs = rawNumber(params['sinceMs']);
  if (sinceMs === null || sinceMs <= 0) {
    throw new BridgeError('invalid_params', 'sinceMs is required');
  }
  const untilMs = rawNumber(params['untilMs']) ?? Date.now();
  if (untilMs <= sinceMs) throw new BridgeError('invalid_params', 'untilMs must be after sinceMs');
  return {
    sinceMs: Math.trunc(sinceMs),
    untilMs: Math.trunc(untilMs),
    limit: clampInt(params['limit'], 1, MAX_TELEMETRY_ROWS, 1_000),
    filter: parseFilter(params['filter']),
  };
}

function rawNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function parseSubscribe(params: unknown): { filter: TelemetryFilter; afterSequence: number } {
  if (params !== undefined && !isRecord(params)) {
    throw new BridgeError('invalid_params', 'subscribe params must be an object');
  }
  const raw = isRecord(params) ? params : {};
  const after = clampInt(raw['afterSequence'], 0, Number.MAX_SAFE_INTEGER, 0);
  return { filter: parseFilter(raw['filter']), afterSequence: after };
}

function parseTimeRange(params: unknown): TimeRangeParams {
  if (!isRecord(params)) throw new BridgeError('invalid_params', 'time-range params must be an object');
  const mode = params['mode'];
  if (mode !== 'live' && mode !== 'fixed') {
    throw new BridgeError('invalid_params', 'mode must be live or fixed');
  }
  const since = rawNumber(params['sinceMs']);
  const until = rawNumber(params['untilMs']);
  const preset = typeof params['preset'] === 'string' ? params['preset'].slice(0, 40) : null;
  return {
    mode,
    ...(since !== null ? { sinceMs: since } : {}),
    ...(until !== null ? { untilMs: until } : {}),
    preset,
  };
}

function safeBatch(records: LogRecord[]): LogRecord[] {
  const batch = records.slice(0, MAX_TELEMETRY_BATCH);
  // Keep the batch bounded even when individual records carry large payloads.
  let encoded = 0;
  const out: LogRecord[] = [];
  for (const record of batch) {
    let size = 0;
    try {
      size = JSON.stringify(record).length;
    } catch {
      continue;
    }
    if (encoded + size > 512 * 1024) break;
    encoded += size;
    out.push(record);
  }
  return out;
}

export class ExtensionBridge {
  private readonly options: ExtensionBridgeOptions;
  private listener: ((event: MessageEvent) => void) | null = null;
  private initialised = false;
  private disposed = false;
  private readonly subscriptions = new Map<string, Subscription>();
  private subscriptionNonce = 0;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly unsubscribeBus: () => void;
  private readonly unsubscribeTicker: (() => void) | null;

  constructor(options: ExtensionBridgeOptions) {
    this.options = options;
    this.unsubscribeBus = options.telemetry.register((records, gap) =>
      this.onLiveRecords(records, gap),
    );
    this.unsubscribeTicker = options.manifest.capabilities.includes('ticker.read')
      ? options.ticker.subscribeState((state) => this.pushTicker(state))
      : null;
  }

  attach(): void {
    if (this.listener !== null || this.disposed) return;
    this.listener = (event: MessageEvent) => {
      if (event.source !== this.options.frameWindow) return;
      this.handleData(event.data);
    };
    this.options.hostWindow.addEventListener('message', this.listener);
    this.options.onState({ status: 'booting', detail: 'module frame attached' });
  }

  /** Test seam: process a message already attributed to this frame. */
  handleData(raw: unknown): void {
    if (this.disposed) return;
    const parsed = parseModuleMessage(raw);
    if (!parsed.ok) {
      this.options.onState({ status: 'degraded', detail: parsed.error });
      return;
    }
    const message = parsed.message;
    switch (message.kind) {
      case 'hello':
        if (
          message.moduleId !== this.options.manifest.id ||
          message.instanceId !== this.options.instanceId
        ) {
          this.options.onState({
            status: 'failed',
            detail: 'module identity does not match the installed manifest',
          });
          return;
        }
        this.initialised = true;
        this.post(this.initMessage());
        return;
      case 'ready':
        this.options.onState({
          status: message.status === 'ok' ? 'ready' : message.status,
          detail: message.detail ?? null,
        });
        return;
      case 'request':
        void this.handleRequest(message);
        return;
      case 'context':
        try {
          this.broadcastFromModule(message.context);
        } catch (error) {
          this.options.onState({
            status: 'degraded',
            detail: error instanceof Error ? error.message : 'context rejected',
          });
        }
        return;
      case 'event':
        if (message.event === 'state' && isRecord(message.data)) {
          const status = message.data['status'];
          if (status === 'degraded' || status === 'ready' || status === 'failed') {
            const detail =
              typeof message.data['detail'] === 'string'
                ? message.data['detail'].slice(0, 400)
                : null;
            this.options.onState({ status, detail });
          }
        }
        return;
    }
  }

  /** Safe to call on iframe load; a later hello repeats it idempotently. */
  sendInit(): void {
    if (!this.disposed) this.post(this.initMessage());
  }

  pushTheme(): void {
    this.post({
      v: 1,
      kind: 'event',
      event: 'theme',
      data: { contract: this.options.manifest.themeContract, tokens: this.readThemeTokens() },
    });
  }

  pushIntent(intent: string, context: Context): void {
    if (!this.initialised) return;
    this.post({ v: 1, kind: 'event', event: 'intent', data: { intent, context } });
  }

  pushContext(context: Context): void {
    if (!this.initialised) return;
    this.post({ v: 1, kind: 'event', event: 'context', data: { context } });
  }

  pushWindow(): void {
    this.post({
      v: 1,
      kind: 'event',
      event: 'investigation',
      data: this.options.hub.getWindow(),
    });
  }

  pushConfig(config: Record<string, unknown>): void {
    this.post({ v: 1, kind: 'event', event: 'config', data: config });
  }

  /** Push the current public ticker state (config, pause, phase reference). */
  pushTicker(state?: TickerPublicState): void {
    if (!this.initialised || !this.options.manifest.capabilities.includes('ticker.read')) return;
    this.post({
      v: 1,
      kind: 'event',
      event: 'ticker',
      data: state ?? this.options.ticker.getPublicState(),
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.subscriptions.clear();
    this.unsubscribeBus();
    this.unsubscribeTicker?.();
    this.post({ v: 1, kind: 'event', event: 'dispose' });
    if (this.listener !== null) {
      this.options.hostWindow.removeEventListener('message', this.listener);
      this.listener = null;
    }
    this.options.onState({ status: 'closed', detail: null });
  }

  private initMessage(): HostToModuleMessage {
    const { manifest, instanceId, hub, config } = this.options;
    return {
      v: 1,
      kind: 'init',
      sdkVersion: 1,
      instanceId,
      moduleId: manifest.id,
      moduleName: manifest.name,
      moduleVersion: manifest.version,
      capabilities: [...manifest.capabilities],
      theme: { contract: manifest.themeContract, tokens: this.readThemeTokens() },
      config,
      investigation: hub.getWindow(),
      connection: {
        state: this.options.telemetry.connectionState(),
        cursor: this.options.telemetry.cursor(),
      },
      fdc3: {
        appId: manifest.id,
        intents: [...manifest.fdc3.intents.handles],
        contexts: {
          publishes: [...manifest.fdc3.contexts.publishes],
          subscribes: [...manifest.fdc3.contexts.subscribes],
        },
        currentContexts: this.options.hub.currentContextsSnapshot(),
      },
      ...(manifest.capabilities.includes('ticker.read')
        ? { ticker: this.options.ticker.getPublicState() }
        : {}),
    };
  }

  private async handleRequest(
    message: Extract<ModuleToHostMessage, { kind: 'request' }>,
  ): Promise<void> {
    try {
      if (!this.initialised) {
        throw new BridgeError('not_initialised', 'hello must precede requests');
      }
      const capability = capabilityForMethod(message.method);
      if (capability !== null && !this.options.manifest.capabilities.includes(capability)) {
        throw new BridgeError(
          'capability_denied',
          `${message.method} requires capability ${capability}`,
        );
      }
      const result = await this.execute(message.method, message.params);
      this.post({ v: 1, kind: 'response', id: message.id, ok: true, result });
    } catch (error) {
      const code = error instanceof BridgeError ? error.code : 'internal_error';
      const messageText = error instanceof Error ? error.message : 'request failed';
      this.post({
        v: 1,
        kind: 'response',
        id: message.id,
        ok: false,
        error: { code, message: messageText.slice(0, 400) },
      });
    }
  }

  private async execute(method: ModuleRequestMethod, params: unknown): Promise<unknown> {
    switch (method) {
      case 'telemetry.recent': {
        const parsed = parseRecent(params);
        return {
          records: this.options.telemetry.recent(parsed.limit, parsed.filter),
          filter: parsed.filter,
          cursor: this.options.telemetry.cursor(),
          connection: this.options.telemetry.connectionState(),
        };
      }
      case 'telemetry.query':
        return this.queryTelemetry(parseQuery(params));
      case 'telemetry.subscribe': {
        const parsed = parseSubscribe(params);
        this.subscriptionNonce += 1;
        const id = `sub-${this.subscriptionNonce}`;
        const lastSequence =
          parsed.afterSequence > 0 ? parsed.afterSequence : this.options.telemetry.cursor();
        this.subscriptions.set(id, {
          id,
          filter: parsed.filter,
          lastSequence,
          queue: [],
          dropped: 0,
        });
        return { subscriptionId: id, afterSequence: lastSequence };
      }
      case 'telemetry.unsubscribe': {
        if (!isRecord(params) || typeof params['subscriptionId'] !== 'string') {
          throw new BridgeError('invalid_params', 'subscriptionId is required');
        }
        const removed = this.subscriptions.delete(params['subscriptionId']);
        return { removed };
      }
      case 'fdc3.getDirectory': {
        const directory: DirectoryResult = {
          apps: this.options.hub.directory(),
          intents: this.options.hub
            .directoryIntents()
            .map((entry) => ({ intent: entry.intent, appIds: entry.apps.map((app) => app.appId) })),
        };
        return directory;
      }
      case 'fdc3.broadcast': {
        if (!isRecord(params) || params['context'] === undefined) {
          throw new BridgeError('invalid_params', 'context is required');
        }
        const context = this.broadcastFromModule(params['context']);
        return { delivered: true, type: context.type };
      }
      case 'fdc3.raiseIntent': {
        const input = params as RaiseIntentParams;
        if (!isRecord(input) || typeof input.intent !== 'string') {
          throw new BridgeError('invalid_params', 'intent is required');
        }
        if (!this.options.manifest.fdc3.intents.raises.includes(input.intent)) {
          throw new BridgeError('intent_denied', `intent ${input.intent} is not declared by this module`);
        }
        if (!isValidIntentName(input.intent)) {
          throw new BridgeError('invalid_params', 'invalid intent name');
        }
        const resolution = await this.options.hub.raiseIntent(input.intent, input.context);
        return { handled: true, source: resolution.source };
      }
      case 'investigation.get':
        return {
          window: this.options.hub.getWindow(),
          contexts: this.options.hub.currentContextsSnapshot(),
        };
      case 'investigation.setTimeRange': {
        const parsed = parseTimeRange(params);
        return this.options.hub.setWindow({
          mode: parsed.mode,
          sinceMs: parsed.sinceMs ?? null,
          untilMs: parsed.untilMs ?? null,
          preset: parsed.preset ?? null,
        });
      }
      case 'investigation.focusTrace': {
        if (!isRecord(params) || typeof params['traceId'] !== 'string') {
          throw new BridgeError('invalid_params', 'traceId is required');
        }
        const traceId = params['traceId'].trim();
        if (traceId.length === 0 || traceId.length > 200) {
          throw new BridgeError('invalid_params', 'traceId is invalid');
        }
        this.options.hub.broadcast(
          {
            type: LATTICE_CONTEXTS.trace,
            traceId,
            id: { traceId },
          },
          { origin: 'module' },
        );
        return { focused: true, traceId };
      }
      case 'config.save': {
        if (!isRecord(params) || params['config'] === undefined) {
          throw new BridgeError('invalid_params', 'config is required');
        }
        const validated = validateModuleConfig(this.options.manifest, params['config']);
        if (!validated.ok) {
          throw new BridgeError('invalid_params', validated.errors[0] ?? 'invalid configuration');
        }
        this.options.onConfigSaved(validated.config);
        return validated.config;
      }
      case 'catalog.open': {
        if (!isRecord(params) || typeof params['moduleId'] !== 'string') {
          throw new BridgeError('invalid_params', 'moduleId is required');
        }
        this.options.onOpenModule(params['moduleId']);
        return { opened: true, moduleId: params['moduleId'] };
      }
      case 'ticker.state':
        return this.options.ticker.getPublicState();
      case 'ticker.setPaused': {
        if (!isRecord(params) || typeof params['paused'] !== 'boolean') {
          throw new BridgeError('invalid_params', 'paused must be a boolean');
        }
        this.options.ticker.setGlobalPaused(params['paused']);
        return { paused: this.options.ticker.isGlobalPaused() };
      }
      case 'host.status':
        return {
          connection: this.options.telemetry.connectionState(),
          cursor: this.options.telemetry.cursor(),
          sdkVersion: 1,
          instanceId: this.options.instanceId,
          moduleId: this.options.manifest.id,
        };
    }
  }

  private broadcastFromModule(raw: unknown): Context {
    const validated = validateContext(raw);
    if (!validated.ok) throw new BridgeError('invalid_params', validated.error);
    const context = validated.context;
    if (!this.options.manifest.fdc3.contexts.publishes.includes(context.type)) {
      throw new BridgeError(
        'context_denied',
        `context type ${context.type} is not declared in fdc3.contexts.publishes`,
      );
    }
    return this.options.hub.broadcast(context, { origin: 'module' });
  }

  private async queryTelemetry(
    params: Required<TelemetryQueryParams> & { filter: TelemetryFilter },
  ): Promise<{ records: LogRecord[]; complete: boolean; truncated: boolean; pages: number }> {
    const bySequence = new Map<number, LogRecord>();
    let after = 0;
    let pages = 0;
    let complete = false;
    let truncated = false;
    while (pages < 20) {
      const page = await this.options.queryClient.fetchPage({
        since_ms: params.sinceMs,
        until_ms: params.untilMs,
        ...(params.filter.component !== undefined ? { component: params.filter.component } : {}),
        ...(params.filter.level !== undefined ? { level: params.filter.level as never } : {}),
        ...(params.filter.q !== undefined ? { q: params.filter.q } : {}),
        after,
        limit: 500,
        scan_budget: 200_000,
      });
      pages += 1;
      for (const record of page.hits) {
        if (record.timestamp_utc_ms >= params.sinceMs && record.timestamp_utc_ms <= params.untilMs) {
          bySequence.set(record.runtime_sequence, record);
        }
      }
      if (bySequence.size >= params.limit) {
        truncated = true;
        break;
      }
      const next = page.nextAfter;
      if (!page.hasMore || page.exhausted || next === null || next <= after) {
        complete = true;
        break;
      }
      after = next;
      if (page.budgetHit) break;
    }
    const records = [...bySequence.values()]
      .sort((a, b) => a.runtime_sequence - b.runtime_sequence)
      .slice(0, params.limit);
    return { records, complete, truncated, pages };
  }

  private onLiveRecords(records: readonly LogRecord[], gap: boolean): void {
    if (this.disposed || this.subscriptions.size === 0) return;
    for (const subscription of this.subscriptions.values()) {
      if (gap) {
        this.post({
          v: 1,
          kind: 'event',
          event: 'telemetry.gap',
          data: { subscriptionId: subscription.id, from: subscription.lastSequence + 1, to: records[0]?.runtime_sequence ?? null },
        });
      }
      for (const record of records) {
        if (record.runtime_sequence <= subscription.lastSequence) continue;
        subscription.lastSequence = record.runtime_sequence;
        if (!matchesTelemetryFilter(record, subscription.filter)) continue;
        subscription.queue.push(record);
        if (subscription.queue.length > MAX_QUEUED_PER_SUBSCRIPTION) {
          subscription.queue.shift();
          subscription.dropped += 1;
        }
      }
    }
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, FLUSH_MS);
  }

  private flush(): void {
    for (const subscription of this.subscriptions.values()) {
      if (subscription.queue.length === 0) continue;
      const batch = safeBatch(subscription.queue.splice(0, MAX_TELEMETRY_BATCH));
      const dropped = subscription.dropped;
      subscription.dropped = 0;
      this.post({
        v: 1,
        kind: 'event',
        event: 'telemetry.batch',
        data: {
          subscriptionId: subscription.id,
          records: batch,
          dropped,
          nextSequence: subscription.lastSequence,
        },
      });
    }
    if ([...this.subscriptions.values()].some((sub) => sub.queue.length > 0)) {
      this.scheduleFlush();
    }
  }

  private readThemeTokens(): Record<string, string> {
    const tokens: Record<string, string> = {};
    try {
      const style = this.options.hostWindow.getComputedStyle(
        this.options.hostWindow.document.documentElement,
      );
      for (const name of Array.from(style)) {
        if (!name.startsWith('--nai-')) continue;
        const value = style.getPropertyValue(name).trim();
        if (value.length > 0) tokens[name] = value;
      }
    } catch {
      // A missing document is a test environment, not a module failure.
    }
    return tokens;
  }

  private post(message: HostToModuleMessage): void {
    if (this.disposed && message.kind !== 'event') return;
    try {
      this.options.frameWindow.postMessage(message, '*');
    } catch {
      // A torn-down frame cannot receive; the panel shows its own closed state.
    }
  }
}

export function isKnownContextType(value: string): boolean {
  return isValidContextType(value);
}
