import type { AppIdentifier, AppIntent } from '@finos/fdc3-standard';
import type { Context } from '@finos/fdc3-context';
import {
  State,
  type AppRegistration,
  type FDC3Server,
  type InstanceID,
  type ServerContext,
} from '@finos/fdc3-web-impl';

export interface GatewayServerCallbacks {
  createInstance(appId: string, source?: AppIdentifier): Promise<InstanceID>;
  closeInstance(instanceId: InstanceID): Promise<void>;
  postToInstance(message: object, instanceId: InstanceID): Promise<void>;
  instanceRegistered(details: AppRegistration): void;
  stateChanged(instanceId: InstanceID, state: State): void;
  log(message: string): void;
}

/**
 * ServerContext for the official FINOS Desktop Agent.
 *
 * It owns only the wire-facing registration map. The approved app profile and
 * channel state remain in the FINOS handlers; local app execution remains in
 * LatticeInteropHub. This class never invents a channel or intent registry.
 */
export class GatewayServerContext implements ServerContext<AppRegistration> {
  readonly registrations = new Map<InstanceID, AppRegistration>();
  private readonly callbacks: GatewayServerCallbacks;
  private readonly providerName: string;
  private readonly providerVersionValue: string;
  private readonly fdc3VersionValue: string;
  private server: FDC3Server | null = null;

  constructor(
    callbacks: GatewayServerCallbacks,
    options: { provider: string; providerVersion: string; fdc3Version: string },
  ) {
    this.callbacks = callbacks;
    this.providerName = options.provider;
    this.providerVersionValue = options.providerVersion;
    this.fdc3VersionValue = options.fdc3Version;
  }

  createUUID(): string {
    const cryptoApi = globalThis.crypto as Crypto | undefined;
    if (cryptoApi !== undefined && typeof cryptoApi.randomUUID === 'function') {
      return cryptoApi.randomUUID();
    }
    return `fdc3-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`;
  }

  async post(message: object, instanceId: InstanceID): Promise<void> {
    await this.callbacks.postToInstance(message, instanceId);
  }

  async open(appId: string, source?: AppIdentifier): Promise<InstanceID> {
    return this.callbacks.createInstance(appId, source);
  }

  async close(instanceId: InstanceID): Promise<void> {
    await this.callbacks.closeInstance(instanceId);
  }

  setFDC3Server(server: FDC3Server): void {
    this.server = server;
  }

  setInstanceDetails(uuid: InstanceID, details: AppRegistration): void {
    this.registrations.set(uuid, { ...details });
    this.callbacks.instanceRegistered({ ...details });
  }

  getInstanceDetails(uuid: InstanceID): AppRegistration | undefined {
    return this.registrations.get(uuid);
  }

  async setAppState(app: InstanceID, state: State): Promise<void> {
    const registration = this.registrations.get(app);
    if (registration === undefined || registration.state === state) return;
    registration.state = state;
    this.callbacks.stateChanged(app, state);
  }

  async getConnectedApps(): Promise<AppRegistration[]> {
    return [...this.registrations.values()].filter((app) => app.state === State.Connected);
  }

  async getAllApps(): Promise<AppRegistration[]> {
    return [...this.registrations.values()];
  }

  async isAppConnected(app: InstanceID): Promise<boolean> {
    return this.registrations.get(app)?.state === State.Connected;
  }

  log(message: string): void {
    this.callbacks.log(message);
  }

  provider(): string {
    return this.providerName;
  }

  providerVersion(): string {
    return this.providerVersionValue;
  }

  fdc3Version(): string {
    return this.fdc3VersionValue;
  }

  async narrowIntents(
    _raiser: AppIdentifier,
    appIntents: AppIntent[],
    _context: Context,
  ): Promise<AppIntent[]> {
    return appIntents;
  }

  /** Used by the gateway after a revoked/disconnected instance is removed. */
  removeRegistration(instanceId: InstanceID): void {
    this.registrations.delete(instanceId);
  }

  /** Used only for diagnostics; the official server remains the authority. */
  fdc3Server(): FDC3Server | null {
    return this.server;
  }
}
