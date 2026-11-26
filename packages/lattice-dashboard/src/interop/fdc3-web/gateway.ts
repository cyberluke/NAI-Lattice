/**
 * Approved FDC3 web-application gateway.
 *
 * The protocol engine is the official FINOS `@finos/fdc3-web-impl`
 * DefaultFDC3Server (the implementation behind the FINOS browser demo and
 * Sail's web agent). Lattice supplies the application isolation profile and
 * the bridge to LatticeInteropHub; it does not re-implement a channel
 * registry, intent resolver or application lifecycle authority.
 *
 * Isolation rules:
 *  - only a host-policy-approved origin and a persisted approved record may
 *    open an interoperable frame;
 *  - the actual `event.source` must be the registered contentWindow;
 *  - `event.origin` must be the exact approved origin, never `null`;
 *  - identity/actual URLs must stay inside the approved app path;
 *  - instance id and connection generation are bound per frame;
 *  - an approved app gets WCP/DACP only: no NAI SDK, no native capability.
 */

import { ref, type Ref } from 'vue';
import {
  BroadcastHandler,
  ChannelType,
  DefaultFDC3Server,
  IntentHandler,
  State,
  type ChannelState,
} from '@finos/fdc3-web-impl';
import type {
  Context,
  ContextMetadata,
  DirectoryApp as LatticeDirectoryApp,
} from '../../extensions/contracts';
import type { FinosRemoteApp } from '../directory';
import { EXECUTION_CHAIN_RESULT_SCHEMA } from '../execution-chain';
import type { LatticeInteropHub } from '../hub';
import { normalizeAppIdentifier, toAppProvidableMetadata } from '../metadata';
import {
  EMPTY_INTEROP_POLICY,
  isOriginApproved,
  type InteropHostPolicy,
} from './policy';
import { MutableDirectory } from './directory';
import {
  isApprovedFdc3App,
  validateHelloIdentity,
  validateValidateIdentity,
  type ApprovedFdc3App,
} from './identity';
import {
  GatewayServerContext,
  type GatewayServerCallbacks,
} from './server-context';

export interface GatewayFrame {
  postMessage(message: unknown, targetOrigin: string, transfer?: Transferable[]): void;
}

export type Fdc3AppConnectionState =
  | 'pending'
  | 'connected'
  | 'rejected'
  | 'disconnected'
  | 'revoked';

export interface Fdc3AppRuntimeStatus {
  schema: 'nai.fdc3.app.status.v1';
  appId: string;
  instanceId: string;
  origin: string;
  state: Fdc3AppConnectionState;
  generation: number;
  connectionAttempts: number;
  connectedAt: string | null;
  channels: string[];
  lastError: string | null;
  failureClass: string | null;
  local: boolean;
}

interface GatewayInstance {
  descriptor: ApprovedFdc3App | null;
  appId: string;
  instanceId: string;
  frame: GatewayFrame | null;
  port: MessagePort | null;
  state: Fdc3AppConnectionState;
  generation: number;
  connectionAttempts: number;
  connectedAt: string | null;
  channels: string[];
  lastError: string | null;
  failureClass: string | null;
  local: boolean;
  cleaning: boolean;
  connectionAttemptUuid: string | null;
  /** The initial iframe load is expected; only later loads are reloads. */
  frameLoaded: boolean;
}

export interface GatewayMessageLike {
  data: unknown;
  origin: string;
  source: unknown;
}

export interface Fdc3WebGatewayOptions {
  hub: LatticeInteropHub;
  localDirectory: () => LatticeDirectoryApp[];
  policy: () => InteropHostPolicy;
  openApproved: (app: ApprovedFdc3App) => void | Promise<void>;
  closeApproved: (instanceId: string) => void;
  openLocal: (appId: string) => Promise<void> | void;
  messageTarget?: EventTarget | null;
  now?: () => Date;
  provider?: string;
  providerVersion?: string;
  fdc3Version?: string;
}

const HUB_APP_ID = 'nai.lattice.hub';
const DA_APP_ID = 'nai.lattice.fdc3-web-agent';
export const NAI_LATTICE_USER_CHANNEL = 'fdc3.channel.nai-lattice';
const NAI_LATTICE_APP_CHANNEL = 'nai.lattice';
const MAX_MESSAGE_BYTES = 256 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isMessage(value: unknown): value is Record<string, unknown> & { type: string } {
  return isRecord(value) && typeof value['type'] === 'string';
}

function userChannels(): ChannelState[] {
  const channels: ChannelState[] = [];
  for (let index = 1; index <= 8; index += 1) {
    channels.push({
      id: `fdc3.channel.${index}`,
      type: ChannelType.user,
      context: [],
      displayMetadata: { name: `Channel ${index}`, color: `#${((index * 0x234567) & 0xffffff).toString(16).padStart(6, '0')}` },
    });
  }
  channels.push({
    id: NAI_LATTICE_USER_CHANNEL,
    type: ChannelType.user,
    context: [],
    displayMetadata: { name: 'NAI Lattice', color: '#35d0ba' },
  });
  channels.push({
    id: NAI_LATTICE_APP_CHANNEL,
    type: ChannelType.app,
    context: [],
    displayMetadata: { name: 'Lattice app channel', color: '#2a7f8f' },
  });
  return channels;
}

/**
 * The approved FDC3 profile. This is separate from signed `nai.module.v1`
 * extensions and from display-only remote websites.
 */
export class Fdc3WebGateway {
  readonly revision: Ref<number> = ref(0);
  private readonly options: Fdc3WebGatewayOptions;
  private readonly now: () => Date;
  private readonly sc: GatewayServerContext;
  private readonly directory: MutableDirectory;
  private readonly server: DefaultFDC3Server;
  private readonly broadcastHandler: BroadcastHandler;
  private readonly intentHandler: IntentHandler;
  private readonly instances = new Map<string, GatewayInstance>();
  private readonly approvedApps = new Map<string, FinosRemoteApp>();
  private readonly openApprovedInstances = new Set<string>();
  private policyValue: InteropHostPolicy = EMPTY_INTEROP_POLICY;
  private publishingLocal = false;
  private unsubscribeHub: (() => void) | null = null;
  private messageTarget: EventTarget | null;
  private readonly messageListener = (event: Event): void => {
    const message = event as MessageEvent;
    this.handleMessage({
      data: message.data,
      origin: message.origin,
      source: message.source,
    });
  };

  constructor(options: Fdc3WebGatewayOptions) {
    this.options = options;
    this.now = options.now ?? (() => new Date());
    this.messageTarget = options.messageTarget ?? null;
    this.directory = new MutableDirectory(options.localDirectory);
    this.sc = new GatewayServerContext(this.callbacks(), {
      provider: options.provider ?? 'NAI Lattice',
      providerVersion: options.providerVersion ?? '0.1.4',
      fdc3Version: options.fdc3Version ?? '3.0.0',
    });
    this.server = new DefaultFDC3Server(this.sc, this.directory, userChannels(), true);
    this.sc.setFDC3Server(this.server);
    const broadcast = this.server.handlers.find(
      (handler): handler is BroadcastHandler => handler instanceof BroadcastHandler,
    );
    const intent = this.server.handlers.find(
      (handler): handler is IntentHandler => handler instanceof IntentHandler,
    );
    if (broadcast === undefined || intent === undefined) {
      throw new Error('FINOS Desktop Agent handlers are unavailable');
    }
    this.broadcastHandler = broadcast;
    this.intentHandler = intent;
    this.wrapOfficialHandlers();
    this.unsubscribeHub = options.hub.addContextListener(null, (context, metadata) => {
      this.publishLocalContext(context, metadata ?? null);
    });
    this.attachMessageListener();
    this.policyValue = options.policy();
  }

  setPolicy(policy: InteropHostPolicy): void {
    this.policyValue = policy;
    for (const instance of [...this.instances.values()]) {
      if (instance.local || instance.descriptor === null) continue;
      if (!isOriginApproved(policy, instance.descriptor.origin)) {
        this.revoke(instance.instanceId, 'origin_revoked');
      }
    }
    for (const app of [...this.approvedApps.values()]) {
      if (!isOriginApproved(policy, app.origin)) this.approvedApps.delete(app.appId);
    }
    this.bump();
  }

  policy(): InteropHostPolicy {
    return this.policyValue;
  }

  setApprovedApps(apps: FinosRemoteApp[]): void {
    this.approvedApps.clear();
    const approved: FinosRemoteApp[] = [];
    for (const app of apps) {
      if (!app.available || !isOriginApproved(this.policyValue, app.origin)) continue;
      this.approvedApps.set(app.appId, app);
      approved.push(app);
    }
    this.directory.setRemoteApps(approved);
    this.bump();
  }

  isApprovedApp(appId: string): boolean {
    return this.approvedApps.has(appId);
  }

  approvedApp(appId: string): FinosRemoteApp | null {
    return this.approvedApps.get(appId) ?? null;
  }

  attachFrame(descriptor: ApprovedFdc3App, frame: GatewayFrame): Fdc3AppRuntimeStatus | null {
    if (!isApprovedFdc3App(descriptor)) return null;
    if (!isOriginApproved(this.policyValue, descriptor.origin)) return null;
    const known = this.approvedApps.get(descriptor.appId);
    if (
      known !== undefined &&
      (known.url !== descriptor.url || known.origin !== descriptor.origin)
    ) {
      return null;
    }
    if (known === undefined) {
      // A persisted approved panel can mount before the live directory is
      // fetched. Register its exact approved record so WCP5/getInfo can read
      // authoritative app metadata; a later directory refresh replaces it.
      this.approvedApps.set(descriptor.appId, {
        kind: 'remote',
        appId: descriptor.appId,
        title: descriptor.title,
        description: 'Approved FDC3 application',
        version: '0.0.0',
        publisher: '',
        type: 'web',
        url: descriptor.url,
        origin: descriptor.origin,
        iconUrl: null,
        intents: [],
        contexts: [],
        sailInjectApi: null,
        compatibility: 'unverified',
        fdc3Version: null,
        available: true,
        unavailableReason: null,
        note: null,
      });
      this.directory.setRemoteApps([...this.approvedApps.values()]);
    }
    const existing = this.instances.get(descriptor.instanceId);
    if (existing !== undefined) {
      if (existing.local) return null;
      if (existing.frame !== null && existing.frame !== frame) {
        // A workspace transition (popout/redock/remount) recreated the frame.
        // Retire the old generation before the new frame may handshake.
        this.disconnect(existing.instanceId, 'frame_recreated');
        return this.attachFrame(descriptor, frame);
      }
      if (
        existing.descriptor !== null &&
        (existing.descriptor.appId !== descriptor.appId ||
          existing.descriptor.origin !== descriptor.origin)
      ) {
        return null;
      }
      existing.frame = frame;
      // The same panel reloaded; retire the old wire connection but keep the
      // instance identity for a valid WCP4 reconnect.
      if (existing.port !== null || existing.state === 'connected') {
        this.disconnectTransport(existing, 'navigation');
      }
    } else {
      const instance: GatewayInstance = {
        descriptor,
        appId: descriptor.appId,
        instanceId: descriptor.instanceId,
        frame,
        port: null,
        state: 'pending',
        generation: 0,
        connectionAttempts: 0,
        connectedAt: null,
        channels: [],
        lastError: null,
        failureClass: null,
        local: false,
        cleaning: false,
        connectionAttemptUuid: null,
        frameLoaded: false,
      };
      this.instances.set(instance.instanceId, instance);
      this.sc.setInstanceDetails(instance.instanceId, {
        state: State.Pending,
        appId: descriptor.appId,
        instanceId: descriptor.instanceId,
      });
    }
    this.bump();
    return this.statusFor(descriptor.instanceId);
  }

  handleFrameLoad(instanceId: string): void {
    const instance = this.instances.get(instanceId);
    if (instance === undefined || instance.local) return;
    // The initial document load is expected and may race the WCP handshake.
    // Treating it as a reload would tear down a valid connection.
    if (!instance.frameLoaded) {
      instance.frameLoaded = true;
      return;
    }
    if (instance.port !== null || instance.state === 'connected') {
      const wasConnected = instance.state === 'connected';
      this.disconnectTransport(instance, 'navigation');
      instance.state = 'pending';
      if (wasConnected) this.recordLifecycle(instance, 'app.disconnect', 'frame navigated or reloaded');
      this.bump();
    } else if (instance.state === 'rejected' || instance.state === 'disconnected') {
      instance.state = 'pending';
      instance.lastError = null;
      instance.failureClass = null;
      this.bump();
    }
  }

  revoke(instanceId: string, reason = 'revoked'): void {
    const instance = this.instances.get(instanceId);
    if (instance === undefined) return;
    this.disconnectTransport(instance, reason);
    instance.state = 'revoked';
    instance.channels = [];
    instance.connectedAt = null;
    this.instances.delete(instanceId);
    this.sc.removeRegistration(instanceId);
    if (!instance.local) this.openApprovedInstances.delete(instanceId);
    this.recordFailure(instance, 'app.revoked', reason, 'revoked');
    this.bump();
  }

  /**
   * Detach a closing panel. The frame identity check prevents a stale
   * component unmount from killing a connection already re-established by a
   * recreated frame for the same logical instance.
   */
  detachFrame(instanceId: string, frame: GatewayFrame | null = null): void {
    const instance = this.instances.get(instanceId);
    if (instance === undefined) return;
    if (frame !== null && instance.frame !== null && instance.frame !== frame) return;
    this.disconnect(instanceId, 'panel_closed');
  }

  /** Revoke a frame error only when that exact frame is still current. */
  revokeFrame(instanceId: string, frame: GatewayFrame | null, reason = 'frame_error'): void {
    const instance = this.instances.get(instanceId);
    if (instance === undefined) return;
    if (frame !== null && instance.frame !== null && instance.frame !== frame) return;
    this.revoke(instanceId, reason);
  }

  /**
   * Graceful lifecycle disconnect: close the port, remove official handler
   * registrations and drop the instance without recording a security failure.
   */
  private disconnect(instanceId: string, reason: string): void {
    const instance = this.instances.get(instanceId);
    if (instance === undefined) return;
    const wasConnected = instance.state === 'connected';
    this.disconnectTransport(instance, reason);
    instance.state = 'disconnected';
    instance.channels = [];
    instance.connectedAt = null;
    this.instances.delete(instanceId);
    this.sc.removeRegistration(instanceId);
    if (!instance.local) this.openApprovedInstances.delete(instanceId);
    if (wasConnected) this.recordLifecycle(instance, 'app.disconnect', reason);
    this.bump();
  }

  /**
   * Revokes approved instances no longer represented by a workspace panel.
   * Call after layout restore/preset switch, not on every Dockview move.
   */
  reconcileInstances(activeInstanceIds: Iterable<string>): string[] {
    const keep = new Set(activeInstanceIds);
    const removed: string[] = [];
    for (const [instanceId, instance] of [...this.instances]) {
      if (instance.local || keep.has(instanceId)) continue;
      this.disconnect(instanceId, 'workspace_instance_missing');
      removed.push(instanceId);
    }
    return removed;
  }

  statusFor(instanceId: string): Fdc3AppRuntimeStatus | null {
    const instance = this.instances.get(instanceId);
    if (instance === undefined) return null;
    return {
      schema: 'nai.fdc3.app.status.v1',
      appId: instance.appId,
      instanceId: instance.instanceId,
      origin: instance.descriptor?.origin ?? '',
      state: instance.state,
      generation: instance.generation,
      connectionAttempts: instance.connectionAttempts,
      connectedAt: instance.connectedAt,
      channels: [...instance.channels],
      lastError: instance.lastError,
      failureClass: instance.failureClass,
      local: instance.local,
    };
  }

  instanceIds(): string[] {
    return [...this.instances.keys()];
  }

  disconnectAll(reason = 'shutdown'): void {
    for (const id of [...this.instances.keys()]) this.revoke(id, reason);
  }

  dispose(): void {
    this.detachMessageListener();
    this.disconnectAll('gateway_disposed');
    this.unsubscribeHub?.();
    this.unsubscribeHub = null;
    this.server.shutdown();
  }

  /**
   * Pure message entry point for tests and embedding hosts. `source` is the
   * actual iframe contentWindow; it is never trusted from the payload.
   */
  handleMessage(event: GatewayMessageLike): void {
    if (!isMessage(event.data) || event.data['type'] !== 'WCP1Hello') return;
    const raw = event.data;
    const instance = [...this.instances.values()].find(
      (candidate) => !candidate.local && candidate.frame === event.source,
    );
    if (instance === undefined || instance.descriptor === null) return;
    if (instance.state === 'connected') {
      this.recordFailure(instance, 'app.connect.failed', 'duplicate WCP1Hello on a connected instance', 'duplicate_instance');
      return;
    }
    if (instance.port !== null) {
      // A retry before WCP4 validation replaces an incomplete handshake; a
      // connected instance is never silently replaced.
      this.disconnectTransport(instance, 'handshake_retry');
    }
    const hello = isRecord(raw['payload']) ? raw['payload'] : null;
    const meta = isRecord(raw['meta']) ? raw['meta'] : null;
    const connectionAttemptUuid =
      meta !== null && typeof meta['connectionAttemptUuid'] === 'string'
        ? meta['connectionAttemptUuid']
        : null;
    if (connectionAttemptUuid === null) {
      this.recordFailure(instance, 'app.connect.failed', 'WCP1Hello has no connectionAttemptUuid', 'invalid_handshake');
      return;
    }
    if (event.origin === 'null' || event.origin.length === 0) {
      this.rejectInstance(instance, 'opaque_origin', 'opaque document origin is not an identity');
      return;
    }
    const identity = validateHelloIdentity(
      hello as never,
      instance.descriptor,
      event.origin,
    );
    if (!identity.ok) {
      this.rejectInstance(instance, identity.failureClass, identity.error);
      return;
    }
    const channel = new MessageChannel();
    const port = channel.port2;
    instance.port = port;
    instance.state = 'pending';
    instance.generation += 1;
    instance.connectionAttempts += 1;
    instance.connectionAttemptUuid = connectionAttemptUuid;
    port.onmessage = (messageEvent) => {
      void this.handlePortMessage(instance, port, messageEvent.data);
    };
    port.onmessageerror = () => {
      this.rejectInstance(instance, 'invalid_message', 'MessagePort messageerror');
    };
    port.start?.();
    try {
      instance.frame?.postMessage(
        {
          type: 'WCP3Handshake',
          meta: { connectionAttemptUuid, timestamp: this.now() },
          payload: {
            channelSelectorUrl: false,
            intentResolverUrl: false,
            fdc3Version: this.options.fdc3Version ?? '3.0.0',
            messageExchangeTimeout: 20_000,
            appLaunchTimeout: 30_000,
          },
        },
        instance.descriptor.origin,
        [channel.port1],
      );
    } catch (error) {
      this.disconnectTransport(instance, 'handshake_failed');
      this.rejectInstance(
        instance,
        'invalid_handshake',
        error instanceof Error ? error.message : 'WCP3Handshake delivery failed',
      );
      return;
    }
    this.bump();
  }

  private callbacks(): GatewayServerCallbacks {
    return {
      createInstance: (appId) => this.createInstance(appId),
      closeInstance: async (instanceId) => {
        const instance = this.instances.get(instanceId);
        if (instance !== undefined && !instance.local) {
          this.options.closeApproved(instanceId);
          this.revoke(instanceId, 'closed');
        }
      },
      postToInstance: async (message, instanceId) => {
        const instance = this.instances.get(instanceId);
        if (instance === undefined) return;
        if (instance.local) {
          // The official IntentHandler awaits this post before sending the
          // raiseIntentResponse. A local hub bridge must return immediately;
          // otherwise a result can arrive before the raising app has installed
          // its pending resolution and Workbench getResult() observes null.
          void this.handleLocalPost(message, instance).catch((error) => {
            this.recordFailure(
              instance,
              'message.rejected',
              error instanceof Error ? error.message : 'local intent handler failed',
              'local_bridge',
            );
          });
          return;
        }
        if (instance.port === null) {
          this.recordFailure(instance, 'message.rejected', 'no live MessagePort for approved app', 'port_closed');
          return;
        }
        try {
          instance.port.postMessage(message);
        } catch (error) {
          this.recordFailure(
            instance,
            'message.rejected',
            error instanceof Error ? error.message : 'postMessage failed',
            'port_closed',
          );
        }
      },
      instanceRegistered: () => this.bump(),
      stateChanged: (instanceId, state) => this.onStateChanged(instanceId, state),
      log: () => {
        // The official handlers log routine protocol decisions; lifecycle
        // evidence is recorded below without arbitrary payloads.
      },
    };
  }

  private async createInstance(appId: string): Promise<string> {
    const local = this.options.localDirectory().find((app) => app.appId === appId);
    if (local !== undefined) {
      const existing = this.instances.get(`local:${appId}`);
      if (existing !== undefined) return existing.instanceId;
      const instanceId = `local:${appId}`;
      const instance: GatewayInstance = {
        descriptor: null,
        appId,
        instanceId,
        frame: null,
        port: null,
        state: 'pending',
        generation: 1,
        connectionAttempts: 1,
        connectedAt: null,
        channels: [],
        lastError: null,
        failureClass: null,
        local: true,
        cleaning: false,
        connectionAttemptUuid: null,
        frameLoaded: true,
      };
      this.instances.set(instanceId, instance);
      this.sc.setInstanceDetails(instanceId, {
        state: State.Pending,
        appId,
        instanceId,
      });
      await this.options.openLocal(appId);
      for (const intent of local.intents) {
        this.intentHandler.onAddIntentListener(
          {
            type: 'addIntentListenerRequest',
            meta: { requestUuid: this.sc.createUUID(), timestamp: this.now() },
            payload: { intent },
          } as never,
          this.sc,
          { appId, instanceId },
        );
      }
      await this.sc.setAppState(instanceId, State.Connected);
      instance.state = 'connected';
      instance.connectedAt = this.now().toISOString();
      this.recordLifecycle(instance, 'app.connect', 'local Lattice app connected as an intent target');
      this.bump();
      return instanceId;
    }

    const approved = this.approvedApps.get(appId);
    if (approved === undefined) throw new Error('OpenError.AppNotFound');
    if (!isOriginApproved(this.policyValue, approved.origin)) {
      throw new Error('OpenError.AppNotAvailable');
    }
    const instanceId = this.sc.createUUID();
    const descriptor: ApprovedFdc3App = {
      appId: approved.appId,
      title: approved.title,
      url: approved.url,
      origin: approved.origin,
      instanceId,
    };
    if (!isApprovedFdc3App(descriptor)) throw new Error('OpenError.InvalidArguments');
    const instance: GatewayInstance = {
      descriptor,
      appId,
      instanceId,
      frame: null,
      port: null,
      state: 'pending',
      generation: 1,
      connectionAttempts: 0,
      connectedAt: null,
      channels: [],
      lastError: null,
      failureClass: null,
      local: false,
      cleaning: false,
      connectionAttemptUuid: null,
      frameLoaded: false,
    };
    this.instances.set(instanceId, instance);
    this.sc.setInstanceDetails(instanceId, {
      state: State.Pending,
      appId,
      instanceId,
    });
    try {
      await this.options.openApproved(descriptor);
    } catch (error) {
      this.instances.delete(instanceId);
      this.sc.removeRegistration(instanceId);
      throw error;
    }
    this.openApprovedInstances.add(instanceId);
    this.recordLifecycle(instance, 'app.open', 'approved FDC3 app panel opened');
    this.bump();
    return instanceId;
  }

  private async handlePortMessage(
    instance: GatewayInstance,
    port: MessagePort,
    raw: unknown,
  ): Promise<void> {
    if (instance.port !== port || instance.state === 'revoked') return;
    if (!isMessage(raw)) {
      this.rejectInstance(instance, 'invalid_message', 'DACP message has no type');
      return;
    }
    let bytes = 0;
    try {
      bytes = JSON.stringify(raw)?.length ?? 0;
    } catch {
      bytes = Number.POSITIVE_INFINITY;
    }
    if (bytes > MAX_MESSAGE_BYTES) {
      this.rejectInstance(instance, 'invalid_message', 'DACP message exceeds the size bound');
      return;
    }
    if (raw['type'] === 'WCP6Goodbye') {
      this.disconnectTransport(instance, 'goodbye');
      instance.state = 'disconnected';
      this.recordLifecycle(instance, 'app.disconnect', 'application sent WCP6Goodbye');
      this.bump();
      return;
    }
    if (raw['type'] === 'WCP4ValidateAppIdentity') {
      const payload = isRecord(raw['payload']) ? raw['payload'] : null;
      const identity = validateValidateIdentity(
        payload as never,
        instance.descriptor as ApprovedFdc3App,
        instance.descriptor?.origin ?? '',
      );
      if (!identity.ok) {
        try {
          port.postMessage({
            type: 'WCP5ValidateAppIdentityFailedResponse',
            meta: {
              connectionAttemptUuid: instance.connectionAttemptUuid ?? this.sc.createUUID(),
              timestamp: this.now(),
            },
            payload: { message: identity.error },
          });
        } catch {
          // The app is already gone; the refusal is still recorded.
        }
        this.rejectInstance(instance, identity.failureClass, identity.error);
        return;
      }
      try {
        await this.server.receive(
          raw as never,
          instance.instanceId,
        );
      } catch (error) {
        this.rejectInstance(
          instance,
          'invalid_handshake',
          error instanceof Error ? error.message : 'identity validation failed',
        );
      }
      return;
    }
    if (instance.state !== 'connected') {
      this.recordFailure(
        instance,
        'message.rejected',
        'DACP message received before WCP4 identity validation',
        'handshake_required',
      );
      return;
    }
    if (raw['type'] === 'openRequest' && this.handleLocalOpenRequest(instance, raw)) {
      return;
    }
    try {
      await this.server.receive(raw as never, instance.instanceId);
    } catch (error) {
      this.recordFailure(
        instance,
        'message.rejected',
        error instanceof Error ? error.message : 'DACP request failed',
        'protocol_error',
      );
    }
  }

  private handleLocalOpenRequest(instance: GatewayInstance, raw: Record<string, unknown>): boolean {
    const payload = isRecord(raw['payload']) ? raw['payload'] : null;
    const app = payload !== null && isRecord(payload['app']) ? payload['app'] : null;
    const appId = app !== null && typeof app['appId'] === 'string' ? app['appId'] : null;
    if (appId === null || !this.options.localDirectory().some((entry) => entry.appId === appId)) {
      return false;
    }
    const meta = isRecord(raw['meta']) ? raw['meta'] : null;
    const requestUuid =
      meta !== null && typeof meta['requestUuid'] === 'string' ? meta['requestUuid'] : null;
    void (async () => {
      try {
        const instanceId = await this.createInstance(appId);
        if (instance.port !== null) {
          instance.port.postMessage({
            type: 'openResponse',
            meta: { requestUuid: requestUuid ?? this.sc.createUUID(), timestamp: this.now() },
            payload: { appIdentifier: { appId, instanceId } },
          });
        }
      } catch (error) {
        this.recordFailure(
          instance,
          'app.open.failed',
          error instanceof Error ? error.message : 'local open failed',
          'open_failed',
        );
      }
    })();
    return true;
  }

  private async handleLocalPost(message: object, instance: GatewayInstance): Promise<void> {
    if (!isMessage(message) || message['type'] !== 'intentEvent') return;
    const payload = isRecord(message['payload']) ? message['payload'] : null;
    const meta = isRecord(message['meta']) ? message['meta'] : null;
    if (payload === null || meta === null) return;
    const intent = typeof payload['intent'] === 'string' ? payload['intent'] : null;
    const context = isRecord(payload['context']) ? payload['context'] : null;
    const remote = isRecord(payload['metadata']) ? payload['metadata'] : null;
    const raiseIntentRequestUuid =
      typeof payload['raiseIntentRequestUuid'] === 'string'
        ? payload['raiseIntentRequestUuid']
        : null;
    const source = remote !== null ? normalizeAppIdentifier(remote['source']) : null;
    const rawTimestamp = remote !== null ? remote['timestamp'] : null;
    const timestamp =
      rawTimestamp instanceof Date
        ? rawTimestamp.toISOString()
        : typeof rawTimestamp === 'string'
          ? rawTimestamp
          : null;
    const fdc3TraceId = remote !== null && typeof remote['traceId'] === 'string' ? remote['traceId'] : null;
    const signature =
      remote !== null && isRecord(remote['signature']) ? remote['signature'] : null;
    const antiReplay =
      remote !== null && isRecord(remote['antiReplay']) ? remote['antiReplay'] : null;
    const custom =
      remote !== null && isRecord(remote['custom']) ? remote['custom'] : null;
    if (intent === null || context === null || source === null || raiseIntentRequestUuid === null) {
      this.recordFailure(instance, 'message.rejected', 'local intentEvent is malformed', 'protocol_error');
      return;
    }
    const metadata: ContextMetadata = {
      source,
      timestamp: timestamp ?? this.now().toISOString(),
      traceId: fdc3TraceId ?? this.sc.createUUID(),
      ...(signature !== null ? { signature: signature as never } : {}),
      ...(antiReplay !== null ? { antiReplay: antiReplay as never } : {}),
      ...(custom !== null ? { custom: custom as Record<string, unknown> } : {}),
    };
    try {
      const resolution = await this.options.hub.raiseIntent(
        intent,
        context as Context,
        instance.appId,
        {
          source,
          metadata: toAppProvidableMetadata(metadata),
          direction: 'inbound',
        },
      );
      const result = await resolution.getResult().catch(() => undefined);
      // Do not deliver a result for a connection generation that was replaced
      // or revoked while the hub-backed handler was running.
      if (this.instances.get(instance.instanceId) !== instance) return;
      const intentResult =
        result === undefined ? {} : { context: this.toResultContext(result) };
      this.intentHandler.intentResultRequest(
        {
          type: 'intentResultRequest',
          meta: { requestUuid: this.sc.createUUID(), timestamp: this.now() },
          payload: {
            intentEventUuid:
              typeof meta['requestUuid'] === 'string' ? meta['requestUuid'] : this.sc.createUUID(),
            raiseIntentRequestUuid,
            intentResult,
          },
        } as never,
        this.sc,
        { appId: instance.appId, instanceId: instance.instanceId },
      );
    } catch (error) {
      this.recordFailure(
        instance,
        'intent.failed',
        error instanceof Error ? error.message : 'local intent failed',
        'intent_failed',
      );
      if (this.instances.get(instance.instanceId) !== instance) return;
      this.intentHandler.intentResultRequest(
        {
          type: 'intentResultRequest',
          meta: { requestUuid: this.sc.createUUID(), timestamp: this.now() },
          payload: {
            intentEventUuid:
              typeof meta['requestUuid'] === 'string' ? meta['requestUuid'] : this.sc.createUUID(),
            raiseIntentRequestUuid,
            intentResult: {},
          },
        } as never,
        this.sc,
        { appId: instance.appId, instanceId: instance.instanceId },
      );
    }
  }

  private toResultContext(result: unknown): Context {
    if (isRecord(result) && typeof result['type'] === 'string') {
      return result as Context;
    }
    if (isRecord(result)) {
      return { type: EXECUTION_CHAIN_RESULT_SCHEMA, ...result };
    }
    return { type: 'fdc3.nothing', value: result };
  }

  private onStateChanged(instanceId: string, state: State): void {
    const instance = this.instances.get(instanceId);
    if (instance === undefined) return;
    if (state === State.Connected && !instance.local) {
      instance.state = 'connected';
      instance.connectedAt = this.now().toISOString();
      this.recordLifecycle(instance, 'app.connect', 'identity validated; DACP connection established');
      this.bump();
      return;
    }
    if (state === State.Terminated) {
      if (instance.cleaning) return;
      queueMicrotask(() => {
        if (this.instances.has(instanceId)) {
          this.disconnectTransport(instance, 'terminated');
          instance.state = 'disconnected';
          this.recordLifecycle(instance, 'app.disconnect', 'application terminated');
          this.bump();
        }
      });
    }
  }

  private disconnectTransport(instance: GatewayInstance, reason: string): void {
    const port = instance.port;
    if (port !== null) {
      try {
        port.onmessage = null;
        port.onmessageerror = null;
        port.close();
      } catch {
        // A dead port is already closed.
      }
      instance.port = null;
    }
    if (instance.local) return;
    if (instance.cleaning) return;
    instance.cleaning = true;
    try {
      this.server.cleanup(instance.instanceId);
    } finally {
      instance.cleaning = false;
    }
    void reason;
  }

  private rejectInstance(
    instance: GatewayInstance,
    failureClass: string,
    error: string,
  ): void {
    this.disconnectTransport(instance, failureClass);
    instance.state = 'rejected';
    instance.lastError = error;
    instance.failureClass = failureClass;
    instance.connectedAt = null;
    this.recordFailure(instance, 'app.connect.failed', error, failureClass);
    this.bump();
  }

  private recordLifecycle(
    instance: GatewayInstance,
    kind: 'app.connect' | 'app.open' | 'app.disconnect',
    detail: string,
  ): void {
    const source = {
      appId: instance.appId,
      instanceId: instance.instanceId,
      ...(instance.descriptor !== null ? { desktopAgent: 'NAI Lattice' } : {}),
    };
    this.options.hub.recordInteropEvent({
      kind,
      direction: instance.local ? 'local' : 'inbound',
      channel: 'fdc3.wcp',
      source,
      destination: { appId: DA_APP_ID },
      error: detail,
      failureClass: null,
      now: this.now(),
    });
  }

  private recordFailure(
    instance: GatewayInstance,
    kind: 'app.connect.failed' | 'app.open.failed' | 'app.disconnect' | 'app.revoked' | 'message.rejected' | 'intent.failed',
    error: string,
    failureClass: string,
  ): void {
    this.options.hub.recordInteropEvent({
      kind,
      direction: 'inbound',
      channel: 'fdc3.wcp',
      source: {
        appId: instance.appId,
        instanceId: instance.instanceId,
      },
      destination: { appId: DA_APP_ID },
      error,
      failureClass,
      now: this.now(),
    });
    instance.lastError = error;
    instance.failureClass = failureClass;
    this.bump();
  }

  private publishLocalContext(context: Context, metadata: ContextMetadata | null): void {
    if (!context.type.startsWith('fdc3.')) return;
    if (metadata?.source !== undefined) {
      const sourceId = metadata.source.appId;
      if (this.instances.has(metadata.source.instanceId ?? '') || this.approvedApps.has(sourceId)) {
        return;
      }
    }
    const appProvided = metadata !== null ? toAppProvidableMetadata(metadata) : undefined;
    const traceId = metadata?.traceId ?? this.sc.createUUID();
    const source = metadata?.source ?? { appId: HUB_APP_ID };
    const request = {
      type: 'broadcastRequest',
      meta: { requestUuid: this.sc.createUUID(), timestamp: this.now() },
      payload: {
        channelId: NAI_LATTICE_USER_CHANNEL,
        context,
        ...(appProvided !== undefined
          ? { metadata: { ...appProvided, traceId } }
          : { metadata: { traceId } }),
      },
    };
    this.publishingLocal = true;
    try {
      this.broadcastHandler.handleBroadcastRequest(
        request as never,
        this.sc,
        {
          appId: source.appId,
          instanceId: source.instanceId ?? `${source.appId}@1`,
        },
      );
    } finally {
      this.publishingLocal = false;
    }
  }

  private wrapOfficialHandlers(): void {
    const originalBroadcast = this.broadcastHandler.handleBroadcastRequest.bind(
      this.broadcastHandler,
    );
    this.broadcastHandler.handleBroadcastRequest = (request, sc, from) => {
      const payload = isRecord(request) ? request['payload'] : null;
      const context = payload !== null && isRecord(payload['context']) ? payload['context'] : null;
      const appMetadata =
        payload !== null && isRecord(payload['metadata']) ? payload['metadata'] : null;
      const traceId =
        appMetadata !== null && typeof appMetadata['traceId'] === 'string'
          ? appMetadata['traceId']
          : sc.createUUID();
      const enriched =
        payload === null || context === null
          ? request
          : {
              ...request,
              payload: {
                ...payload,
                metadata: { ...(appMetadata ?? {}), traceId },
              },
            };
      originalBroadcast(enriched as never, sc, from);
      if (this.publishingLocal || from.appId === HUB_APP_ID) return;
      const contextType =
        context !== null && typeof context['type'] === 'string' ? context['type'] : null;
      if (contextType === null || !contextType.startsWith('fdc3.')) return;
      const metadata: ContextMetadata = {
        source: { appId: from.appId, instanceId: from.instanceId },
        timestamp: new Date().toISOString(),
        traceId,
        ...(appMetadata !== null && isRecord(appMetadata['signature'])
          ? { signature: appMetadata['signature'] as never }
          : {}),
        ...(appMetadata !== null && isRecord(appMetadata['antiReplay'])
          ? { antiReplay: appMetadata['antiReplay'] as never }
          : {}),
        ...(appMetadata !== null && isRecord(appMetadata['custom'])
          ? { custom: appMetadata['custom'] as Record<string, unknown> }
          : {}),
      };
      this.options.hub.receiveExternal(
        context,
        metadata,
        {
          channelId:
            payload !== null && typeof payload['channelId'] === 'string'
              ? payload['channelId']
              : 'default',
        },
      );
    };
    const originalJoin = this.broadcastHandler.handleJoinUserChannelRequest.bind(
      this.broadcastHandler,
    );
    this.broadcastHandler.handleJoinUserChannelRequest = (request, sc, from) => {
      originalJoin(request, sc, from);
      const channelId = isRecord(request) && isRecord(request['payload'])
        ? request['payload']['channelId']
        : null;
      this.recordChannel(from, typeof channelId === 'string' ? channelId : null, true);
    };
    const originalLeave = this.broadcastHandler.handleLeaveCurrentChannelRequest.bind(
      this.broadcastHandler,
    );
    this.broadcastHandler.handleLeaveCurrentChannelRequest = (request, sc, from) => {
      originalLeave(request, sc, from);
      this.recordChannel(from, null, false);
    };
  }

  private recordChannel(
    from: { appId: string; instanceId: string },
    channelId: string | null,
    joined: boolean,
  ): void {
    const instance = this.instances.get(from.instanceId);
    if (instance !== undefined) {
      if (joined && channelId !== null && !instance.channels.includes(channelId)) {
        instance.channels.push(channelId);
      }
      if (!joined) instance.channels = [];
      this.bump();
    }
    this.options.hub.recordInteropEvent({
      kind: joined ? 'channel.join' : 'channel.leave',
      direction: 'inbound',
      channel: channelId ?? 'default',
      source: { appId: from.appId, instanceId: from.instanceId },
      destination: { appId: DA_APP_ID },
      now: this.now(),
    });
  }

  private attachMessageListener(): void {
    this.messageTarget?.addEventListener('message', this.messageListener);
  }

  private detachMessageListener(): void {
    this.messageTarget?.removeEventListener('message', this.messageListener);
    this.messageTarget = null;
  }

  private bump(): void {
    this.revision.value += 1;
  }
}
