/**
 * Local FDC3-shaped desktop-agent hub.
 *
 * Lattice modules — built-in and independently packaged — share typed context,
 * an application directory and intent resolution through this hub. It is the
 * supported FDC3 subset for the NAI workspace, not a replacement for an
 * optional external OpenFin/Sail/FDC3 desktop agent:
 *
 * * contexts: typed, last-value-per-channel, wildcard or typed listeners;
 * * FDC3 3.0 metadata: generated source/timestamp/traceId, forwarded app
 *   metadata, and a `ContextWithMetadata` retrieval path;
 * * intents: app-directory resolution, open-on-demand, bounded pending
 *   delivery while a Dockview module boots, and result metadata;
 * * channels: one app channel (`nai.lattice`) + the shared investigation
 *   window; channel selection for external agents lives in Fdc3Adapter;
 * * a bounded, redacted InteropJournal for local observability.
 *
 * High-volume telemetry never travels through here; it stays on the bounded
 * Lattice feed and the SDK bridge.
 */

import {
  LATTICE_CONTEXTS,
  isValidContextType,
  isValidIntentName,
  validateContext,
  type AppIdentifier,
  type AppMetadata,
  type AppProvidableContextMetadata,
  type Context,
  type ContextMetadata,
  type ContextWithMetadata,
  type DirectoryApp,
  type DirectoryIntent,
  type IntentResolution,
} from '../extensions/contracts';
import type { InvestigationWindow } from '../extensions/protocol';
import {
  InteropJournal,
  type InteropDirection,
  type InteropJournalInput,
} from './journal';
import {
  createContextMetadata,
  fromFdc3Metadata,
  newTraceId,
  normalizeAppIdentifier,
  readLatticeTraceId,
} from './metadata';

export type IntentHandler = (
  intent: string,
  context: Context,
  metadata?: ContextMetadata | null,
) => unknown | Promise<unknown>;

interface PendingIntent {
  intent: string;
  context: Context;
  metadata: ContextMetadata;
  promise: Promise<unknown>;
  resolve: (result: unknown) => void;
  reject: (error: unknown) => void;
}
export type ContextHandler = (
  context: Context,
  metadata?: ContextMetadata | null,
) => void;
export type WindowHandler = (window: InvestigationWindow) => void;
export type ContextClearedHandler = (event: {
  channelId: string;
  contextType: string | null;
}) => void;

type Opener = (context?: Context | null) => void | Promise<void>;

export interface HubBroadcastOptions {
  origin?: 'shell' | 'module' | 'external';
  source?: AppIdentifier;
  metadata?: AppProvidableContextMetadata;
}

export interface IntentRaiseOptions {
  source?: AppIdentifier;
  metadata?: AppProvidableContextMetadata;
  /** `inbound` is used when an external Desktop Agent delivered the intent. */
  direction?: Extract<InteropDirection, 'local' | 'inbound'>;
}

export interface OpenAppOptions {
  source?: AppIdentifier;
  metadata?: AppProvidableContextMetadata;
  /** Default true: the open context is broadcast explicitly after launch. */
  broadcast?: boolean;
}

export interface LatticeInteropHubOptions {
  journal?: InteropJournal;
  now?: () => Date;
  traceIdFactory?: () => string;
}

/** The one local app channel. External user channels are owned by Fdc3Adapter. */
export const LOCAL_APP_CHANNEL = 'nai.lattice';

const MAX_PENDING_PER_APP = 16;
const ECHO_SUPPRESS_MS = 120;
const DEFAULT_SOURCE: AppIdentifier = { appId: 'nai.lattice.shell' };

function serialiseContext(context: Context): string {
  try {
    return JSON.stringify(context);
  } catch {
    return '';
  }
}

function toAppMetadata(target: DirectoryApp): AppMetadata {
  // The local hub resolves intents at app level (one opener/handler set per
  // installed app), so the appId is the stable local instance identity.
  return {
    appId: target.appId,
    instanceId: target.appId,
    name: target.name,
    version: target.version,
    title: target.title,
  };
}

function toAppIdentifier(target: DirectoryApp): AppIdentifier {
  return { appId: target.appId, instanceId: target.appId };
}

export class LatticeInteropHub {
  readonly journal: InteropJournal;
  readonly channelId = LOCAL_APP_CHANNEL;

  private readonly now: () => Date;
  private readonly traceIdFactory: () => string;
  private directoryProvider: () => DirectoryApp[] = () => [];
  private readonly openers = new Map<string, Opener>();
  private readonly intentHandlers = new Map<string, Set<IntentHandler>>();
  private readonly pendingIntents = new Map<string, PendingIntent[]>();
  private readonly contextHandlers = new Set<{ type: string | null; handler: ContextHandler }>();
  private readonly currentContexts = new Map<string, Context>();
  private readonly currentMetadata = new Map<string, ContextMetadata>();
  private readonly windowHandlers = new Set<WindowHandler>();
  private readonly traceHandlers = new Set<(traceId: string) => void>();
  private readonly contextClearedHandlers = new Set<ContextClearedHandler>();
  private windowState: InvestigationWindow = {
    mode: 'live',
    sinceMs: null,
    untilMs: null,
    preset: null,
  };
  private externalBroadcast: ((context: Context, metadata: ContextMetadata) => void) | null = null;
  private suppressEcho: string | null = null;
  private suppressUntil = 0;

  constructor(options: LatticeInteropHubOptions = {}) {
    this.journal = options.journal ?? new InteropJournal();
    this.now = options.now ?? (() => new Date());
    this.traceIdFactory = options.traceIdFactory ?? newTraceId;
  }

  setDirectoryProvider(provider: () => DirectoryApp[]): void {
    this.directoryProvider = provider;
  }

  directory(): DirectoryApp[] {
    return this.directoryProvider();
  }

  directoryIntents(): DirectoryIntent[] {
    const byIntent = new Map<string, DirectoryApp[]>();
    for (const app of this.directory()) {
      for (const intent of app.intents) {
        const list = byIntent.get(intent) ?? [];
        list.push(app);
        byIntent.set(intent, list);
      }
    }
    return [...byIntent.entries()]
      .map(([intent, apps]) => ({ intent, apps }))
      .sort((a, b) => (a.intent < b.intent ? -1 : a.intent > b.intent ? 1 : 0));
  }

  registerOpener(appId: string, opener: Opener): () => void {
    this.openers.set(appId, opener);
    return () => {
      if (this.openers.get(appId) === opener) this.openers.delete(appId);
    };
  }

  registerIntentHandler(appId: string, handler: IntentHandler): () => void {
    const set = this.intentHandlers.get(appId) ?? new Set<IntentHandler>();
    set.add(handler);
    this.intentHandlers.set(appId, set);
    const pending = this.pendingIntents.get(appId);
    if (pending !== undefined && pending.length > 0) {
      this.pendingIntents.delete(appId);
      for (const item of pending) {
        void this.dispatchIntent(appId, item.intent, item.context, item.metadata).then(
          item.resolve,
          item.reject,
        );
      }
    }
    return () => {
      const current = this.intentHandlers.get(appId);
      if (current === undefined) return;
      current.delete(handler);
      if (current.size === 0) this.intentHandlers.delete(appId);
    };
  }

  addContextListener(type: string | null, handler: ContextHandler): () => void {
    if (type !== null && !isValidContextType(type)) {
      throw new Error('ResolveError.MalformedContext: invalid context type');
    }
    const entry = { type, handler };
    this.contextHandlers.add(entry);
    return () => {
      this.contextHandlers.delete(entry);
    };
  }

  getCurrentContext(type?: string): Context | null {
    if (type !== undefined) return this.currentContexts.get(type) ?? null;
    const latest = [...this.currentContexts.values()].at(-1);
    return latest ?? null;
  }

  /**
   * FDC3 3.0 retrieval. Returns null when no metadata was delivered (for
   * example an older external agent that does not provide ContextMetadata)
   * instead of fabricating a source or timestamp.
   */
  getCurrentContextWithMetadata(type?: string): ContextWithMetadata | null {
    const resolvedType =
      type ?? [...this.currentContexts.keys()].at(-1) ?? null;
    if (resolvedType === null) return null;
    const context = this.currentContexts.get(resolvedType);
    const metadata = this.currentMetadata.get(resolvedType);
    if (context === undefined || metadata === undefined) return null;
    return { context, metadata };
  }

  currentContextsSnapshot(): Record<string, Context> {
    return Object.fromEntries(this.currentContexts.entries());
  }

  currentMetadataSnapshot(): Record<string, ContextMetadata> {
    return Object.fromEntries(this.currentMetadata.entries());
  }

  /**
   * Broadcast a validated context to local listeners and, when present, to the
   * external desktop agent. Echoes of our own external broadcast are suppressed.
   */
  broadcast(raw: unknown, options: HubBroadcastOptions = {}): Context {
    const validated = validateContext(raw);
    if (!validated.ok) throw new Error(`ResolveError.MalformedContext: ${validated.error}`);
    const context = validated.context;
    const source = this.resolveSource(options.source);
    const metadata = createContextMetadata(
      source,
      options.metadata,
      this.now,
      this.traceIdFactory,
    );
    this.currentContexts.set(context.type, context);
    this.currentMetadata.set(context.type, metadata);
    this.deliverContext(context, metadata);

    const serialised = serialiseContext(context);
    if (this.externalBroadcast !== null && serialised.length > 0) {
      this.suppressEcho = serialised;
      this.suppressUntil = Date.now() + ECHO_SUPPRESS_MS;
      try {
        this.externalBroadcast(context, metadata);
      } catch {
        // An optional external agent must never break local delivery.
      }
    }
    this.recordJournal({
      kind: 'context.broadcast',
      direction: this.externalBroadcast === null ? 'local' : 'outbound',
      channel: LOCAL_APP_CHANNEL,
      source,
      context,
      metadata,
      now: this.now(),
    });
    if (options.origin === 'module' && context.type === LATTICE_CONTEXTS.trace) {
      const traceId = readLatticeTraceId(context);
      if (traceId !== null) {
        for (const handler of this.traceHandlers) {
          try {
            handler(traceId);
          } catch {
            // One shell consumer must not break interop.
          }
        }
      }
    }
    return context;
  }

  /** Context received from an external desktop agent: local fan-out only. */
  receiveExternal(
    raw: unknown,
    rawMetadata?: unknown,
    options: { channelId?: string | null } = {},
  ): Context | null {
    const validated = validateContext(raw);
    if (!validated.ok) return null;
    const context = validated.context;
    const metadata = fromFdc3Metadata(rawMetadata);
    const serialised = serialiseContext(context);
    if (serialised.length > 0 && this.suppressEcho === serialised && Date.now() < this.suppressUntil) {
      return null;
    }
    this.currentContexts.set(context.type, context);
    if (metadata !== null) this.currentMetadata.set(context.type, metadata);
    else this.currentMetadata.delete(context.type);
    this.deliverContext(context, metadata);
    this.recordJournal({
      kind: 'context.received',
      direction: 'inbound',
      channel: options.channelId ?? 'external',
      source: metadata?.source ?? null,
      context,
      metadata,
      now: this.now(),
    });
    // External trace focus is handled by Fdc3Adapter.onFocusTrace; firing it
    // here would focus twice.
    return context;
  }

  setExternalBroadcast(
    sink: ((context: Context, metadata: ContextMetadata) => void) | null,
  ): void {
    this.externalBroadcast = sink;
  }

  onTraceContext(handler: (traceId: string) => void): () => void {
    this.traceHandlers.add(handler);
    return () => {
      this.traceHandlers.delete(handler);
    };
  }

  onContextCleared(handler: ContextClearedHandler): () => void {
    this.contextClearedHandlers.add(handler);
    return () => {
      this.contextClearedHandlers.delete(handler);
    };
  }

  /**
   * FDC3 3.0 channel context clearing for the local app channel. This is not a
   * Desktop Agent-wide clear; it only affects the `nai.lattice` channel.
   */
  clearContext(contextType?: string): { channelId: string; contextType: string | null; cleared: string[] } {
    if (contextType !== undefined && !isValidContextType(contextType)) {
      throw new Error('ChannelError.MalformedContext: invalid context type');
    }
    const cleared =
      contextType === undefined
        ? [...this.currentContexts.keys()]
        : this.currentContexts.has(contextType)
          ? [contextType]
          : [];
    if (contextType === undefined) {
      this.currentContexts.clear();
      this.currentMetadata.clear();
    } else {
      this.currentContexts.delete(contextType);
      this.currentMetadata.delete(contextType);
    }
    const event = { channelId: LOCAL_APP_CHANNEL, contextType: contextType ?? null };
    for (const handler of this.contextClearedHandlers) {
      try {
        handler(event);
      } catch {
        // One listener must not break the clear operation.
      }
    }
    this.recordJournal({
      kind: 'context.cleared',
      direction: 'local',
      channel: LOCAL_APP_CHANNEL,
      source: DEFAULT_SOURCE,
      contextType: contextType ?? null,
      now: this.now(),
    });
    return { ...event, cleared };
  }

  getWindow(): InvestigationWindow {
    return { ...this.windowState };
  }

  onWindow(handler: WindowHandler): () => void {
    this.windowHandlers.add(handler);
    return () => {
      this.windowHandlers.delete(handler);
    };
  }

  /**
   * Changes the shared investigation window and broadcasts
   * `nai.lattice.time-range` so every linked module can re-query the same
   * interval. The retained-data interval is the only product boundary; resource
   * controls belong to indexed execution, not an arbitrary range cap.
   */
  setWindow(input: Partial<InvestigationWindow>): InvestigationWindow {
    const mode = input.mode ?? this.windowState.mode;
    let next: InvestigationWindow;
    if (mode === 'live') {
      next = { mode: 'live', sinceMs: null, untilMs: null, preset: input.preset ?? 'LIVE' };
    } else {
      const sinceMs = input.sinceMs ?? this.windowState.sinceMs;
      const untilMs = input.untilMs ?? this.windowState.untilMs ?? Date.now();
      if (
        sinceMs === null ||
        !Number.isFinite(sinceMs) ||
        !Number.isFinite(untilMs) ||
        sinceMs <= 0 ||
        untilMs <= sinceMs
      ) {
        throw new Error('ResolveError.MalformedContext: invalid investigation window');
      }
      next = {
        mode: 'fixed',
        sinceMs: Math.trunc(sinceMs),
        untilMs: Math.trunc(untilMs),
        preset: input.preset ?? null,
      };
    }
    this.windowState = next;
    for (const handler of this.windowHandlers) {
      try {
        handler({ ...next });
      } catch {
        // ignore
      }
    }
    try {
      this.broadcast({
        type: LATTICE_CONTEXTS.timeRange,
        mode: next.mode,
        sinceMs: next.sinceMs,
        untilMs: next.untilMs,
        preset: next.preset,
      });
    } catch {
      // The window still applies locally if a listener rejects the context.
    }
    return { ...next };
  }

  async openApp(
    appId: string,
    context?: Context | null,
    options: OpenAppOptions = {},
  ): Promise<AppMetadata> {
    const app = this.directory().find((entry) => entry.appId === appId);
    if (app === undefined) throw new Error('OpenError.AppNotFound');
    if (!app.available) throw new Error('OpenError.AppNotAvailable');
    const opener = this.openers.get(appId);
    if (opener === undefined) throw new Error('OpenError.AppNotFound');
    const source = this.resolveSource(options.source);
    try {
      await opener(context ?? null);
    } catch (error) {
      this.recordJournal({
        kind: 'app.open.failed',
        direction: 'local',
        channel: LOCAL_APP_CHANNEL,
        source,
        destination: toAppIdentifier(app),
        context: context ?? null,
        error: error instanceof Error ? error.message : 'open failed',
        now: this.now(),
      });
      throw error;
    }
    this.recordJournal({
      kind: 'app.open',
      direction: 'local',
      channel: LOCAL_APP_CHANNEL,
      source,
      destination: toAppIdentifier(app),
      context: context ?? null,
      now: this.now(),
    });
    if (context !== undefined && context !== null && options.broadcast !== false) {
      try {
        this.broadcast(context, {
          origin: 'shell',
          source,
          ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
        });
      } catch {
        // ignore malformed caller context; opening already succeeded
      }
    }
    return {
      appId: app.appId,
      instanceId: app.appId,
      name: app.name,
      version: app.version,
      title: app.title,
    };
  }

  /**
   * Resolves an intent against the app directory. If the target module is not
   * mounted, its opener runs once and the intent is queued (bounded) until the
   * module registers a handler. The delivered metadata preserves the caller's
   * FDC3 traceId and adds the agent-owned source/timestamp.
   */
  async raiseIntent(
    intent: string,
    rawContext: unknown,
    appId?: string,
    options: IntentRaiseOptions = {},
  ): Promise<IntentResolution> {
    if (!isValidIntentName(intent)) {
      throw new Error('ResolveError.MalformedContext: invalid intent name');
    }
    const validated = validateContext(rawContext);
    if (!validated.ok) throw new Error(`ResolveError.MalformedContext: ${validated.error}`);
    const context = validated.context;
    const source = this.resolveSource(options.source);
    const metadata = createContextMetadata(
      source,
      options.metadata,
      this.now,
      this.traceIdFactory,
    );
    const direction = options.direction ?? 'local';
    const apps = this.directory().filter(
      (app) => app.available && app.intents.includes(intent),
    );
    let target: DirectoryApp | undefined;
    if (appId !== undefined) {
      target = apps.find((app) => app.appId === appId);
      if (target === undefined) throw new Error('ResolveError.NoAppsFound');
    } else {
      target = apps[0];
      if (target === undefined) throw new Error('ResolveError.NoAppsFound');
    }
    const destination = toAppIdentifier(target);
    this.recordJournal({
      kind: 'intent.request',
      direction,
      channel: direction === 'inbound' ? 'external' : LOCAL_APP_CHANNEL,
      source,
      destination,
      context,
      intent,
      resolution: 'pending',
      metadata,
      now: this.now(),
    });

    let resultPromise: Promise<unknown> = Promise.resolve(undefined);
    try {
      const handlers = this.intentHandlers.get(target.appId);
      if (handlers !== undefined && handlers.size > 0) {
        const result = await this.dispatchIntent(target.appId, intent, context, metadata);
        resultPromise = Promise.resolve(result);
      } else {
        const opener = this.openers.get(target.appId);
        if (opener !== undefined) {
          try {
            await opener(null);
          } catch {
            throw new Error('ResolveError.IntentDeliveryFailed');
          }
          resultPromise = this.queueIntent(target.appId, intent, context, metadata).promise;
        } else {
          resultPromise = this.queueIntent(target.appId, intent, context, metadata).promise;
        }
      }
    } catch (error) {
      this.recordJournal({
        kind: 'intent.failed',
        direction,
        channel: direction === 'inbound' ? 'external' : LOCAL_APP_CHANNEL,
        source,
        destination,
        context,
        intent,
        resolution: 'failed',
        metadata,
        error: error instanceof Error ? error.message : 'intent failed',
        now: this.now(),
      });
      throw error;
    }

    this.recordJournal({
      kind: 'intent.resolved',
      direction,
      channel: direction === 'inbound' ? 'external' : LOCAL_APP_CHANNEL,
      source,
      destination,
      context,
      intent,
      resolution: 'resolved',
      metadata,
      now: this.now(),
    });

    const resolutionSource = toAppMetadata(target);
    return {
      source: resolutionSource,
      intent,
      getResult: async () => resultPromise,
      getResultMetadata: async () =>
        createContextMetadata(
          { appId: target.appId, instanceId: target.appId },
          { traceId: metadata.traceId },
          this.now,
          this.traceIdFactory,
        ),
    };
  }

  findIntent(intent: string): DirectoryIntent {
    if (!isValidIntentName(intent)) throw new Error('ResolveError.MalformedContext');
    const apps = this.directory().filter((app) => app.intents.includes(intent));
    if (apps.length === 0) throw new Error('ResolveError.NoAppsFound');
    return { intent, apps };
  }

  findIntentsByContext(context: Context): DirectoryIntent[] {
    const matches = this.directoryIntents().filter((entry) =>
      entry.apps.some(
        (app) =>
          app.available &&
          (app.contexts.subscribes.includes(context.type) ||
            app.contexts.subscribes.includes('*')),
      ),
    );
    if (matches.length === 0) throw new Error('ResolveError.NoAppsFound');
    return matches;
  }

  private resolveSource(source: AppIdentifier | undefined): AppIdentifier {
    if (source === undefined) return DEFAULT_SOURCE;
    const normalized = normalizeAppIdentifier(source);
    if (normalized === null) throw new Error('ResolveError.MalformedContext: invalid source AppIdentifier');
    return normalized;
  }

  /** Public lifecycle/refusal evidence path for the WCP/DACP gateway. */
  recordInteropEvent(input: Omit<InteropJournalInput, 'latticeTraceId'>): void {
    this.recordJournal(input);
  }

  /**
   * Adds the current Lattice trace id to every envelope for correlation with
   * canonical events, unless the envelope itself is a nai.lattice.trace
   * context (the explicit trace context wins).
   */
  private recordJournal(input: Omit<InteropJournalInput, 'latticeTraceId'>): void {
    const traceContext = this.currentContexts.get(LATTICE_CONTEXTS.trace) ?? null;
    this.journal.record({
      ...input,
      latticeTraceId: readLatticeTraceId(traceContext),
    });
  }

  private deliverContext(context: Context, metadata: ContextMetadata | null): void {
    for (const entry of this.contextHandlers) {
      if (entry.type !== null && entry.type !== context.type) continue;
      try {
        entry.handler(context, metadata);
      } catch {
        // One subscriber must not break the bus.
      }
    }
  }

  private queueIntent(
    appId: string,
    intent: string,
    context: Context,
    metadata: ContextMetadata,
  ): PendingIntent {
    const list = this.pendingIntents.get(appId) ?? [];
    let resolve!: (result: unknown) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<unknown>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // A queued intent may never have a caller waiting for getResult(); keep the
    // rejection observable without producing an unhandled-rejection warning.
    void promise.catch(() => {});
    const item: PendingIntent = {
      intent,
      context,
      metadata,
      promise,
      resolve,
      reject,
    };
    list.push(item);
    while (list.length > MAX_PENDING_PER_APP) {
      const dropped = list.shift();
      dropped?.reject(new Error('ResolveError.IntentDeliveryFailed: pending intent superseded'));
    }
    this.pendingIntents.set(appId, list);
    return item;
  }

  private async dispatchIntent(
    appId: string,
    intent: string,
    context: Context,
    metadata: ContextMetadata,
  ): Promise<unknown> {
    const handlers = this.intentHandlers.get(appId);
    if (handlers === undefined) return undefined;
    let failure: unknown = null;
    let result: unknown = undefined;
    for (const handler of handlers) {
      try {
        const value = await handler(intent, context, metadata);
        if (result === undefined && value !== undefined) result = value;
      } catch (error) {
        // Notify every handler, then surface the first failure to the caller so
        // IntentResolution rejects instead of pretending delivery succeeded.
        if (failure === null) failure = error;
      }
    }
    if (failure !== null) {
      throw failure instanceof Error ? failure : new Error('intent handler failed');
    }
    return result;
  }
}
