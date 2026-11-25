/**
 * Local FDC3-shaped desktop-agent hub.
 *
 * Lattice modules — built-in and independently packaged — share typed context,
 * an application directory and intent resolution through this hub. It is the
 * supported FDC3 subset for the NAI workspace, not a replacement for an
 * optional external OpenFin/FDC3 desktop agent:
 *
 * * contexts: typed, last-value-per-channel, wildcard or typed listeners;
 * * intents: app-directory resolution, open-on-demand and bounded pending
 *   delivery while a Dockview module boots;
 * * channels: one app channel (`nai.lattice`) + the shared investigation window.
 *
 * High-volume telemetry never travels through here; it stays on the bounded
 * Lattice feed and the SDK bridge.
 */

import {
  LATTICE_CONTEXTS,
  isValidContextType,
  isValidIntentName,
  validateContext,
  type AppMetadata,
  type Context,
  type DirectoryApp,
  type DirectoryIntent,
  type IntentResolution,
} from '../extensions/contracts';
import type { InvestigationWindow } from '../extensions/protocol';

export type IntentHandler = (intent: string, context: Context) => void | Promise<void>;
export type ContextHandler = (context: Context) => void;
export type WindowHandler = (window: InvestigationWindow) => void;

type Opener = (context?: Context | null) => void | Promise<void>;

const MAX_PENDING_PER_APP = 16;
const ECHO_SUPPRESS_MS = 120;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readTraceId(context: Context): string | null {
  const direct = context['traceId'] ?? context['trace_id'];
  if (typeof direct === 'string' && direct.trim().length > 0) return direct.trim();
  const id = context['id'];
  if (isRecord(id)) {
    const nested = id['traceId'] ?? id['trace_id'] ?? id['id'];
    if (typeof nested === 'string' && nested.trim().length > 0) return nested.trim();
  }
  return null;
}

function serialiseContext(context: Context): string {
  try {
    return JSON.stringify(context);
  } catch {
    return '';
  }
}

export class LatticeInteropHub {
  private directoryProvider: () => DirectoryApp[] = () => [];
  private readonly openers = new Map<string, Opener>();
  private readonly intentHandlers = new Map<string, Set<IntentHandler>>();
  private readonly pendingIntents = new Map<string, Array<{ intent: string; context: Context }>>();
  private readonly contextHandlers = new Set<{ type: string | null; handler: ContextHandler }>();
  private readonly currentContexts = new Map<string, Context>();
  private readonly windowHandlers = new Set<WindowHandler>();
  private readonly traceHandlers = new Set<(traceId: string) => void>();
  private windowState: InvestigationWindow = {
    mode: 'live',
    sinceMs: null,
    untilMs: null,
    preset: null,
  };
  private externalBroadcast: ((context: Context) => void) | null = null;
  private suppressEcho: string | null = null;
  private suppressUntil = 0;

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
      for (const item of pending) void this.dispatchIntent(appId, item.intent, item.context);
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

  currentContextsSnapshot(): Record<string, Context> {
    return Object.fromEntries(this.currentContexts.entries());
  }

  /**
   * Broadcast a validated context to local listeners and, when present, to the
   * external desktop agent. Echoes of our own external broadcast are suppressed.
   */
  broadcast(raw: unknown, options: { origin?: 'shell' | 'module' } = {}): Context {
    const validated = validateContext(raw);
    if (!validated.ok) throw new Error(`ResolveError.MalformedContext: ${validated.error}`);
    const context = validated.context;
    const origin = options.origin ?? 'shell';
    this.currentContexts.set(context.type, context);
    this.deliverContext(context);
    const serialised = serialiseContext(context);
    if (this.externalBroadcast !== null && serialised.length > 0) {
      this.suppressEcho = serialised;
      this.suppressUntil = Date.now() + ECHO_SUPPRESS_MS;
      try {
        this.externalBroadcast(context);
      } catch {
        // An optional external agent must never break local delivery.
      }
    }
    if (origin === 'module' && context.type === LATTICE_CONTEXTS.trace) {
      const traceId = readTraceId(context);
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
  receiveExternal(raw: unknown): Context | null {
    const validated = validateContext(raw);
    if (!validated.ok) return null;
    const context = validated.context;
    const serialised = serialiseContext(context);
    if (serialised.length > 0 && this.suppressEcho === serialised && Date.now() < this.suppressUntil) {
      return null;
    }
    this.currentContexts.set(context.type, context);
    this.deliverContext(context);
    // External trace focus is handled by Fdc3Adapter.onFocusTrace; firing it
    // here would focus twice.
    return context;
  }

  setExternalBroadcast(sink: ((context: Context) => void) | null): void {
    this.externalBroadcast = sink;
  }

  onTraceContext(handler: (traceId: string) => void): () => void {
    this.traceHandlers.add(handler);
    return () => {
      this.traceHandlers.delete(handler);
    };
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

  async openApp(appId: string, context?: Context | null): Promise<AppMetadata> {
    const app = this.directory().find((entry) => entry.appId === appId);
    if (app === undefined) throw new Error('OpenError.AppNotFound');
    if (!app.available) throw new Error('OpenError.AppNotAvailable');
    const opener = this.openers.get(appId);
    if (opener === undefined) throw new Error('OpenError.AppNotFound');
    await opener(context ?? null);
    if (context !== undefined && context !== null) {
      try {
        this.broadcast(context);
      } catch {
        // ignore malformed caller context; opening already succeeded
      }
    }
    return {
      appId: app.appId,
      name: app.name,
      version: app.version,
      title: app.title,
    };
  }

  /**
   * Resolves an intent against the app directory. If the target module is not
   * mounted, its opener runs once and the intent is queued (bounded) until the
   * module registers a handler.
   */
  async raiseIntent(intent: string, rawContext: unknown, appId?: string): Promise<IntentResolution> {
    if (!isValidIntentName(intent)) {
      throw new Error('ResolveError.MalformedContext: invalid intent name');
    }
    const validated = validateContext(rawContext);
    if (!validated.ok) throw new Error(`ResolveError.MalformedContext: ${validated.error}`);
    const context = validated.context;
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

    const handlers = this.intentHandlers.get(target.appId);
    if (handlers !== undefined && handlers.size > 0) {
      await this.dispatchIntent(target.appId, intent, context);
    } else {
      const opener = this.openers.get(target.appId);
      if (opener !== undefined) {
        try {
          await opener(null);
        } catch {
          throw new Error('ResolveError.IntentDeliveryFailed');
        }
        this.queueIntent(target.appId, intent, context);
      } else {
        this.queueIntent(target.appId, intent, context);
      }
    }

    const source: AppMetadata = {
      appId: target.appId,
      name: target.name,
      version: target.version,
      title: target.title,
    };
    return {
      source,
      intent,
      getResult: async () => undefined,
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

  private deliverContext(context: Context): void {
    for (const entry of this.contextHandlers) {
      if (entry.type !== null && entry.type !== context.type) continue;
      try {
        entry.handler(context);
      } catch {
        // One subscriber must not break the bus.
      }
    }
  }

  private queueIntent(appId: string, intent: string, context: Context): void {
    const list = this.pendingIntents.get(appId) ?? [];
    list.push({ intent, context });
    while (list.length > MAX_PENDING_PER_APP) list.shift();
    this.pendingIntents.set(appId, list);
  }

  private async dispatchIntent(appId: string, intent: string, context: Context): Promise<void> {
    const handlers = this.intentHandlers.get(appId);
    if (handlers === undefined) return;
    for (const handler of handlers) {
      try {
        await handler(intent, context);
      } catch {
        // One handler must not break the resolution loop.
      }
    }
  }
}
