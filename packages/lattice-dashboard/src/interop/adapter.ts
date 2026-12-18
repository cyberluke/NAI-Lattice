import type {
  AppIdentifier as Fdc3AppIdentifier,
  AppProvidableContextMetadata,
  Channel,
  Context,
  DesktopAgent,
  Listener,
} from '@finos/fdc3';
import { shallowRef, type ShallowRef } from 'vue';
import type { LogRecord } from '../telemetry/types';
import type {
  AppIdentifier,
  ContextMetadata as InteropContextMetadata,
} from '../extensions/contracts';
import {
  INSPECT_TRACE_INTENT,
  TRACE_CONTEXT,
  buildLogSelectionContext,
  buildTraceContext,
  isLogSelectionContext,
  readTraceId,
} from './contexts';
import { fromFdc3Metadata } from './metadata';

export type Fdc3Status = 'initializing' | 'ready' | 'unavailable' | 'error';

/**
 * Why an external Desktop Agent is not ready. `not-found` is the normal
 * absence; the rest are distinct discovery/protocol/binding outcomes.
 */
export type Fdc3UnavailableReason =
  | 'not-found'
  | 'discovery-timeout'
  | 'incompatible-protocol'
  | 'permission-denied'
  | 'connection-failure'
  | 'listener-failure'
  | 'disconnected'
  | null;

/** Dedicated app channel for Lattice contexts (frozen contract §10). */
export const LATTICE_APP_CHANNEL = 'nai.lattice';

/**
 * Standard FDC3 intents that the Markets workspace and an external app can
 * raise. Registering a listener makes the Lattice dashboard a real FDC3 target
 * for an external Desktop Agent, not only a context source.
 */
export const EXTERNAL_STANDARD_INTENTS = [
  'ViewChart',
  'ViewInstrument',
  'ViewNews',
  'ViewQuote',
  'ViewResearch',
] as const;

export type ExternalStandardIntent = (typeof EXTERNAL_STANDARD_INTENTS)[number];

export interface ExternalIntentResolution {
  source: AppIdentifier;
  intent: string;
}

export interface ExternalUserChannel {
  id: string;
  name: string | null;
}

/**
 * `app` means the adapter broadcasts/listens on the `nai.lattice` app channel.
 * `default` is the honest fallback for a Desktop Agent without channel
 * support: contexts go through the agent's default channel.
 */
export type Fdc3ChannelMode = 'app' | 'default' | null;

type FocusTraceHandler = (traceId: string) => void;
type ContextHandler = (context: Context, metadata: InteropContextMetadata | null) => void;
type IntentHandler = (
  intent: string,
  context: Context,
  metadata: InteropContextMetadata | null,
) => void;

function isContext(value: unknown): value is Context {
  return (
    isRecord(value) &&
    typeof value['type'] === 'string' &&
    value['type'].length > 0 &&
    value['type'].length <= 120
  );
}

export interface Fdc3AdapterOptions {
  /** Injected agent for tests or an embedding host. `null` means "no agent". */
  agent?: DesktopAgent | null;
  /** Test/host override for discovery. Production uses `window.fdc3`/`getAgent()`. */
  resolveAgent?: () => Promise<DesktopAgent | null>;
  discoveryTimeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function discoverAgent(): Promise<DesktopAgent | null> {
  const injected = (globalThis as { fdc3?: DesktopAgent }).fdc3;
  if (injected !== undefined && injected !== null) return injected;
  const module = await import('@finos/fdc3');
  // The default FDC3 reference UI loads remote iframes (channel selector /
  // intent resolver). This dashboard is fully self-hosted, so both are off.
  const agent = await module.getAgent({ channelSelector: false, intentResolver: false });
  return agent ?? null;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`desktop agent discovery timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function classifyDiscoveryFailure(message: string): {
  reason: Fdc3UnavailableReason;
  detail: string;
  keepMessage: boolean;
} {
  const lower = message.toLowerCase();
  if (lower.includes('agentnotfound') || lower.includes('desktopagentnotfound')) {
    return { reason: 'not-found', detail: 'no external desktop agent', keepMessage: false };
  }
  if (lower.includes('timed out') || lower.includes('timeout')) {
    return {
      reason: 'discovery-timeout',
      detail: 'external desktop agent discovery timed out',
      keepMessage: false,
    };
  }
  if (lower.includes('incompatible') || lower.includes('protocol') || lower.includes('version')) {
    return {
      reason: 'incompatible-protocol',
      detail: 'external desktop agent speaks an incompatible protocol',
      keepMessage: false,
    };
  }
  if (lower.includes('permission') || lower.includes('denied') || lower.includes('notallowed')) {
    return {
      reason: 'permission-denied',
      detail: 'external desktop agent permission was denied',
      keepMessage: false,
    };
  }
  if (lower.includes('disconnect')) {
    return {
      reason: 'disconnected',
      detail: 'external desktop agent disconnected',
      keepMessage: false,
    };
  }
  return {
    reason: 'connection-failure',
    detail: 'external desktop agent connection failed',
    keepMessage: true,
  };
}

function toAppIdentifier(raw: Fdc3AppIdentifier): AppIdentifier {
  return {
    appId: raw.appId,
    ...(raw.instanceId !== undefined ? { instanceId: raw.instanceId } : {}),
    ...(raw.desktopAgent !== undefined ? { desktopAgent: raw.desktopAgent } : {}),
  };
}

/**
 * Thin typed FDC3 adapter. An absent Desktop Agent is a normal state, never an
 * exception and never a fabricated agent: the dashboard stays fully usable.
 */
export class Fdc3Adapter {
  readonly status: ShallowRef<Fdc3Status> = shallowRef('initializing');
  readonly detail: ShallowRef<string | null> = shallowRef(null);
  readonly lastError: ShallowRef<string | null> = shallowRef(null);
  /** True while an explicit re-discovery is in flight. */
  readonly discovering: ShallowRef<boolean> = shallowRef(false);
  /** Structured reason for the non-ready state; null once connected. */
  readonly reason: ShallowRef<Fdc3UnavailableReason> = shallowRef(null);
  readonly agentName: ShallowRef<string | null> = shallowRef(null);
  /** App channel id once joined; null on the default-channel fallback. */
  readonly channel: ShallowRef<string | null> = shallowRef(null);
  readonly channelMode: ShallowRef<Fdc3ChannelMode> = shallowRef(null);
  /** External user channel joined through the Desktop Agent, when supported. */
  readonly userChannel: ShallowRef<string | null> = shallowRef(null);
  readonly userChannels: ShallowRef<ExternalUserChannel[]> = shallowRef([]);
  readonly userChannelsSupported: ShallowRef<boolean> = shallowRef(false);

  private readonly injectedAgent: DesktopAgent | null | undefined;
  private readonly resolveAgent: () => Promise<DesktopAgent | null>;
  private readonly discoveryTimeoutMs: number;
  private agent: DesktopAgent | null = null;
  private channelObject: Channel | null = null;
  private listeners: Listener[] = [];
  private focusHandlers = new Set<FocusTraceHandler>();
  private contextHandlers = new Set<ContextHandler>();
  private intentHandlers = new Set<IntentHandler>();
  private disposed = false;
  private connecting: Promise<void> | null = null;

  constructor(options: Fdc3AdapterOptions = {}) {
    this.injectedAgent = options.agent;
    this.resolveAgent = options.resolveAgent ?? discoverAgent;
    this.discoveryTimeoutMs = options.discoveryTimeoutMs ?? 3000;
  }

  connect(): Promise<void> {
    if (this.disposed || this.status.value === 'ready') return Promise.resolve();
    if (this.connecting !== null) return this.connecting;
    this.discovering.value = true;
    this.connecting = this.doConnect().finally(() => {
      this.connecting = null;
      this.discovering.value = false;
    });
    return this.connecting;
  }

  async selectLog(record: LogRecord): Promise<boolean> {
    return this.raiseSelection(buildLogSelectionContext(record));
  }

  /**
   * Raises a `nai.lattice.logSelection` v1 context on the app channel. An
   * invalid context is rejected locally and never leaves the dashboard.
   */
  async raiseSelection(context: unknown): Promise<boolean> {
    if (!isLogSelectionContext(context)) {
      this.lastError.value = 'selection context failed validation';
      return false;
    }
    return this.raiseContext(context);
  }

  /** Raises a `nai.lattice.trace` context on the app channel. */
  async raiseTrace(traceId: string): Promise<boolean> {
    const id = traceId.trim();
    if (id.length === 0) return false;
    return this.raiseContext(buildTraceContext(id));
  }

  /**
   * Private contexts deliberately stay on the agent's default channel and are
   * never published on the shared `nai.lattice` app channel.
   */
  async raisePrivate(context: Context, metadata?: AppProvidableContextMetadata): Promise<boolean> {
    if (this.disposed || this.agent === null || this.status.value !== 'ready') return false;
    try {
      await this.agent.broadcast(context, metadata);
      this.lastError.value = null;
      return true;
    } catch (error) {
      this.lastError.value = error instanceof Error ? error.message : 'private broadcast failed';
      return false;
    }
  }

  private async raiseContext(
    context: Context,
    metadata?: AppProvidableContextMetadata,
  ): Promise<boolean> {
    if (this.disposed || this.agent === null || this.status.value !== 'ready') return false;
    try {
      if (this.channelObject !== null) {
        await this.channelObject.broadcast(context, metadata);
      } else {
        // Honest fallback for an agent without Channel support.
        await this.agent.broadcast(context, metadata);
      }
      this.lastError.value = null;
      return true;
    } catch (error) {
      this.lastError.value = error instanceof Error ? error.message : 'broadcast failed';
      return false;
    }
  }

  onFocusTrace(handler: FocusTraceHandler): () => void {
    this.focusHandlers.add(handler);
    return () => {
      this.focusHandlers.delete(handler);
    };
  }

  /** Every context received on the Lattice app channel (wildcard listener). */
  onContext(handler: ContextHandler): () => void {
    this.contextHandlers.add(handler);
    return () => {
      this.contextHandlers.delete(handler);
    };
  }

  /** Standard market intents received from an external Desktop Agent. */
  onIntent(handler: IntentHandler): () => void {
    this.intentHandlers.add(handler);
    return () => {
      this.intentHandlers.delete(handler);
    };
  }

  /**
   * Publishes a declared extension/Lattice context on the app channel. Kept
   * separate from `raiseSelection` so the adapter never guesses a payload
   * shape it did not validate at the call site.
   */
  async raiseAny(
    context: Context,
    metadata?: AppProvidableContextMetadata,
  ): Promise<boolean> {
    if (!isContext(context)) {
      this.lastError.value = 'context failed validation';
      return false;
    }
    return this.raiseContext(context, metadata);
  }

  /**
   * Broadcasts on the agent's current user channel. This is the explicit
   * channel-selection path: the user joins a channel, then contexts go there.
   */
  async broadcastOnUserChannel(
    context: Context,
    metadata?: AppProvidableContextMetadata,
  ): Promise<boolean> {
    if (this.disposed || this.agent === null || this.status.value !== 'ready') return false;
    if (!isContext(context)) {
      this.lastError.value = 'context failed validation';
      return false;
    }
    try {
      await this.agent.broadcast(context, metadata);
      this.lastError.value = null;
      return true;
    } catch (error) {
      this.lastError.value = error instanceof Error ? error.message : 'user-channel broadcast failed';
      return false;
    }
  }

  /** Opens an app known to the external Desktop Agent's own app directory. */
  async openApp(
    appId: string,
    context?: Context | null,
    metadata?: AppProvidableContextMetadata,
  ): Promise<AppIdentifier | null> {
    if (this.disposed || this.agent === null || this.status.value !== 'ready') {
      this.lastError.value = 'no desktop agent';
      return null;
    }
    if (typeof appId !== 'string' || appId.trim().length === 0) {
      this.lastError.value = 'appId is required';
      return null;
    }
    if (typeof this.agent.open !== 'function') {
      this.lastError.value = 'desktop agent does not expose open()';
      return null;
    }
    try {
      const result = await this.agent.open(
        { appId: appId.trim() },
        context ?? null,
        metadata,
      );
      this.lastError.value = null;
      return toAppIdentifier(result);
    } catch (error) {
      this.lastError.value = error instanceof Error ? error.message : 'open failed';
      return null;
    }
  }

  /** Raises an intent through the external Desktop Agent, if one is present. */
  async raiseIntent(
    intent: string,
    context: Context,
    appId?: string,
    metadata?: AppProvidableContextMetadata,
  ): Promise<ExternalIntentResolution | null> {
    if (this.disposed || this.agent === null || this.status.value !== 'ready') {
      this.lastError.value = 'no desktop agent';
      return null;
    }
    if (typeof intent !== 'string' || intent.trim().length === 0) {
      this.lastError.value = 'intent is required';
      return null;
    }
    try {
      const resolution = await this.agent.raiseIntent(
        intent.trim(),
        context,
        appId !== undefined ? { appId } : undefined,
        undefined,
        metadata,
      );
      this.lastError.value = null;
      return { source: toAppIdentifier(resolution.source), intent: resolution.intent };
    } catch (error) {
      this.lastError.value = error instanceof Error ? error.message : 'raiseIntent failed';
      return null;
    }
  }

  async refreshUserChannels(): Promise<ExternalUserChannel[]> {
    if (this.disposed || this.agent === null || this.status.value !== 'ready') {
      this.userChannels.value = [];
      this.userChannelsSupported.value = false;
      return [];
    }
    if (typeof this.agent.getUserChannels !== 'function') {
      this.userChannels.value = [];
      this.userChannelsSupported.value = false;
      return [];
    }
    try {
      const channels = await this.agent.getUserChannels();
      const mapped = channels.map((channel) => ({
        id: channel.id,
        name: channel.displayMetadata?.name ?? null,
      }));
      this.userChannels.value = mapped;
      this.userChannelsSupported.value = true;
      this.lastError.value = null;
      return mapped;
    } catch (error) {
      this.userChannels.value = [];
      this.userChannelsSupported.value = false;
      this.lastError.value = error instanceof Error ? error.message : 'user channel lookup failed';
      return [];
    }
  }

  async joinUserChannel(channelId: string): Promise<boolean> {
    if (this.disposed || this.agent === null || this.status.value !== 'ready') {
      this.lastError.value = 'no desktop agent';
      return false;
    }
    if (typeof this.agent.joinUserChannel !== 'function') {
      this.lastError.value = 'desktop agent does not support user channels';
      return false;
    }
    const id = channelId.trim();
    if (id.length === 0) {
      this.lastError.value = 'channel id is required';
      return false;
    }
    try {
      await this.agent.joinUserChannel(id);
      this.userChannel.value = id;
      this.lastError.value = null;
      return true;
    } catch (error) {
      this.lastError.value = error instanceof Error ? error.message : 'joinUserChannel failed';
      return false;
    }
  }

  async leaveCurrentChannel(): Promise<boolean> {
    if (this.disposed || this.agent === null || this.status.value !== 'ready') {
      this.lastError.value = 'no desktop agent';
      return false;
    }
    if (typeof this.agent.leaveCurrentChannel !== 'function') {
      this.lastError.value = 'desktop agent does not support user channels';
      return false;
    }
    try {
      await this.agent.leaveCurrentChannel();
      this.userChannel.value = null;
      this.lastError.value = null;
      return true;
    } catch (error) {
      this.lastError.value = error instanceof Error ? error.message : 'leaveCurrentChannel failed';
      return false;
    }
  }

  /**
   * The embedding host can report a lost transport without pretending the
   * agent never existed. Kept separate from `not-found`.
   */
  markDisconnected(): void {
    if (this.disposed) return;
    this.status.value = 'unavailable';
    this.reason.value = 'disconnected';
    this.detail.value = 'external desktop agent disconnected';
    this.lastError.value = null;
    this.agent = null;
  }

  dispose(): void {
    this.disposed = true;
    for (const listener of this.listeners.splice(0)) {
      this.unsubscribeQuietly(listener);
    }
    this.focusHandlers.clear();
    this.contextHandlers.clear();
    this.intentHandlers.clear();
    this.agent = null;
    this.channelObject = null;
    this.channel.value = null;
    this.channelMode.value = null;
    this.userChannel.value = null;
    this.userChannels.value = [];
    this.userChannelsSupported.value = false;
  }

  private async doConnect(): Promise<void> {
    try {
      let agent: DesktopAgent | null;
      if (this.injectedAgent !== undefined) {
        agent = this.injectedAgent;
      } else {
        agent = await withTimeout(this.resolveAgent(), this.discoveryTimeoutMs);
      }
      if (this.disposed) return;
      if (agent === null) {
        this.status.value = 'unavailable';
        this.reason.value = 'not-found';
        this.detail.value = 'no external desktop agent';
        this.lastError.value = null;
        this.agent = null;
        return;
      }
      try {
        await this.bind(agent);
      } catch (error) {
        if (this.disposed) return;
        this.status.value = 'error';
        this.reason.value = 'listener-failure';
        this.detail.value = 'desktop agent listener registration failed';
        this.lastError.value = error instanceof Error ? error.message : 'listener registration failed';
      }
    } catch (error) {
      if (this.disposed) return;
      const message = error instanceof Error ? error.message : 'discovery failed';
      const failure = classifyDiscoveryFailure(message);
      this.status.value = 'unavailable';
      this.reason.value = failure.reason;
      this.detail.value = failure.detail;
      // A missing external agent is the normal state, not an error to display.
      // Timeout/protocol/permission outcomes are explained by `detail`; only
      // unexpected transport failures retain the raw message.
      this.lastError.value = failure.keepMessage ? message : null;
    }
  }

  private async bind(agent: DesktopAgent): Promise<void> {
    this.agent = agent;
    const channel = await this.resolveAppChannel(agent);
    this.channelObject = channel;
    this.channel.value = channel?.id ?? null;
    this.channelMode.value = channel !== null ? 'app' : 'default';

    const onTraceContext = (context: Context): void => {
      // Listeners only accept the Lattice trace type; other channels/types are
      // ignored here even when an agent forwards a broader stream.
      const traceId = readTraceId(context);
      if (traceId !== null) this.dispatchFocusTrace(traceId);
    };

    if (channel !== null) {
      const contextListener = await channel.addContextListener(TRACE_CONTEXT, onTraceContext);
      this.listeners.push(contextListener);
    } else {
      const contextListener = await agent.addContextListener(TRACE_CONTEXT, onTraceContext);
      this.listeners.push(contextListener);
    }
    const intentListener = await agent.addIntentListener(INSPECT_TRACE_INTENT, (context) => {
      const traceId = readTraceId(context);
      if (traceId !== null) this.dispatchFocusTrace(traceId);
    });
    this.listeners.push(intentListener);

    // Standard market intents: an external app can target the Lattice
    // dashboard and the local hub resolves the intent to the Markets panel.
    for (const intent of EXTERNAL_STANDARD_INTENTS) {
      try {
        const standard = await agent.addIntentListener(intent, (context, metadata) =>
          this.dispatchIntent(intent, context, metadata),
        );
        this.listeners.push(standard);
      } catch {
        // An agent may reject an intent listener; other intents still work.
      }
    }

    // Wildcard channel listener: lets non-trace Lattice contexts reach the
    // local hub when an external agent supports the standard `null` wildcard.
    // Its absence never blocks readiness.
    try {
      const wildcard =
        channel !== null
          ? await channel.addContextListener(null, (context, metadata) =>
              this.dispatchContext(context, metadata),
            )
          : await agent.addContextListener(null, (context, metadata) =>
              this.dispatchContext(context, metadata),
            );
      this.listeners.push(wildcard);
    } catch {
      // Older agents may reject a wildcard listener; trace focus still works.
    }
    if (this.disposed) {
      for (const listener of this.listeners.splice(0)) {
        this.unsubscribeQuietly(listener);
      }
      return;
    }
    // Identity is cosmetic; never let a slow getInfo() block readiness.
    this.agentName.value = await withTimeout(this.readAgentIdentity(agent), 750).catch(
      () => null,
    );
    this.status.value = 'ready';
    this.reason.value = null;
    this.detail.value =
      channel !== null
        ? `desktop agent connected · app channel ${LATTICE_APP_CHANNEL}`
        : 'desktop agent connected · default channel (agent has no app channels)';
    this.lastError.value = null;
    void this.refreshUserChannels();
  }

  private async resolveAppChannel(agent: DesktopAgent): Promise<Channel | null> {
    if (typeof agent.getOrCreateChannel !== 'function') return null;
    try {
      const channel = await withTimeout(agent.getOrCreateChannel(LATTICE_APP_CHANNEL), 1500);
      if (channel === null || typeof channel.id !== 'string' || channel.id.length === 0) return null;
      return channel;
    } catch {
      // Channel support is optional: fall back to the agent's default channel
      // instead of claiming an app channel that does not exist.
      return null;
    }
  }

  private async readAgentIdentity(agent: DesktopAgent): Promise<string | null> {
    try {
      const metadata = await agent.getInfo();
      if (isRecord(metadata)) {
        const name = metadata['name'] ?? metadata['provider'];
        if (typeof name === 'string' && name.length > 0) return name;
      }
    } catch {
      // Info is optional; readiness does not depend on it.
    }
    return null;
  }

  private dispatchFocusTrace(traceId: string): void {
    if (this.disposed) return;
    for (const handler of this.focusHandlers) {
      try {
        handler(traceId);
      } catch {
        // One panel must not break interop delivery.
      }
    }
  }

  private dispatchContext(context: Context, rawMetadata: unknown): void {
    if (this.disposed || !isContext(context)) return;
    const metadata = fromFdc3Metadata(rawMetadata);
    for (const handler of this.contextHandlers) {
      try {
        handler(context, metadata);
      } catch {
        // One consumer must not break interop delivery.
      }
    }
  }

  private dispatchIntent(intent: string, context: Context, rawMetadata: unknown): void {
    if (this.disposed || !isContext(context)) return;
    const metadata = fromFdc3Metadata(rawMetadata);
    for (const handler of this.intentHandlers) {
      try {
        handler(intent, context, metadata);
      } catch {
        // One handler must not break interop delivery.
      }
    }
  }

  private unsubscribeQuietly(listener: Listener): void {
    try {
      const result: unknown = listener.unsubscribe();
      if (
        result !== null &&
        typeof result === 'object' &&
        typeof (result as Promise<void>).catch === 'function'
      ) {
        void (result as Promise<void>).catch(() => {
          // A dead agent must not break teardown.
        });
      }
    } catch {
      // Synchronous throw from a non-conforming agent.
    }
  }
}
