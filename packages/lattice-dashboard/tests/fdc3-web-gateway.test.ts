import { afterEach, describe, expect, it } from 'vitest';
import type { Context, DirectoryApp } from '../src/extensions/contracts';
import { LatticeInteropHub } from '../src/interop/hub';
import { Fdc3WebGateway, NAI_LATTICE_USER_CHANNEL, type GatewayFrame } from '../src/interop/fdc3-web/gateway';
import { MutableDirectory } from '../src/interop/fdc3-web/directory';
import type { ApprovedFdc3App } from '../src/interop/fdc3-web/identity';
import { INTEROP_DIRECTORY_PATH, INTEROP_POLICY_SCHEMA, type InteropHostPolicy } from '../src/interop/fdc3-web/policy';

const ORIGIN = 'https://fdc3.finos.org';
const APP_URL = 'https://fdc3.finos.org/toolbox/fdc3-workbench/';
const INSTANCE = 'instance-workbench-1';

const POLICY: InteropHostPolicy = {
  schema: INTEROP_POLICY_SCHEMA,
  provider: 'NAI Lattice',
  providerVersion: '0.1.0',
  fdc3Version: '3.0.0',
  directoryUrl: INTEROP_DIRECTORY_PATH,
  previewUrl: null,
  approvedOrigins: [ORIGIN],
  remoteApplicationsEnabled: true,
  frameOrigins: [ORIGIN],
  available: true,
  reason: null,
};

const APPROVED: ApprovedFdc3App = {
  appId: 'fdc3-workbench',
  title: 'FDC3 Workbench',
  url: APP_URL,
  origin: ORIGIN,
  instanceId: INSTANCE,
};

const INSTANCE_B = 'instance-workbench-2';
const APPROVED_B: ApprovedFdc3App = {
  ...APPROVED,
  instanceId: INSTANCE_B,
};

const CHART_APP: DirectoryApp = {
  appId: 'nai.lattice.markets-chart',
  name: 'Markets Chart',
  title: 'Markets Chart',
  version: '1.0.0',
  vendor: { id: 'test', name: 'Test' },
  kind: 'builtin',
  moduleType: 'markets-chart',
  intents: ['ViewChart'],
  contexts: { publishes: [], subscribes: ['fdc3.instrument'] },
  capabilities: [],
  available: true,
};

class FakeFrame implements GatewayFrame {
  sent: Array<{ message: unknown; origin: string; transfer?: Transferable[] }> = [];

  postMessage(message: unknown, targetOrigin: string, transfer?: Transferable[]): void {
    this.sent.push({ message, origin: targetOrigin, transfer });
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for gateway state');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function message(type: string, payload: unknown, requestUuid = `${type}-1`): Record<string, unknown> {
  return {
    type,
    meta: { requestUuid, timestamp: new Date() },
    payload,
  };
}

describe('FDC3 WCP/DACP gateway', () => {
  const gateways: Fdc3WebGateway[] = [];

  afterEach(() => {
    for (const gateway of gateways.splice(0)) gateway.dispose();
  });

  function setup(localDirectory: DirectoryApp[] = [CHART_APP]) {
    const hub = new LatticeInteropHub();
    hub.setDirectoryProvider(() => localDirectory);
    const openedLocal: string[] = [];
    const gateway = new Fdc3WebGateway({
      hub,
      localDirectory: () => localDirectory,
      policy: () => POLICY,
      openApproved: () => undefined,
      closeApproved: () => undefined,
      openLocal: (appId) => {
        openedLocal.push(appId);
      },
      messageTarget: null,
      now: () => new Date('2026-11-26T00:00:00.000Z'),
      providerVersion: '0.1.0',
    });
    gateways.push(gateway);
    const frame = new FakeFrame();
    const attached = gateway.attachFrame(APPROVED, frame);
    expect(attached?.state).toBe('pending');
    return { hub, gateway, frame, openedLocal };
  }

  function hello(frame: FakeFrame, overrides: Partial<{ origin: string; actualUrl: string; identityUrl: string }> = {}) {
    const payload = {
      actualUrl: overrides.actualUrl ?? APP_URL,
      identityUrl: overrides.identityUrl ?? APP_URL,
      fdc3Version: '3.0.0',
    };
    return {
      data: {
        type: 'WCP1Hello',
        meta: { connectionAttemptUuid: 'attempt-1', timestamp: new Date() },
        payload,
      },
      origin: overrides.origin ?? ORIGIN,
      source: frame,
    };
  }

  it('resolves the local ViewChart app in the official directory', () => {
    const directory = new MutableDirectory(() => [CHART_APP]);
    const apps = directory.retrieveApps('fdc3.instrument', 'ViewChart', undefined);
    expect(apps.map((app) => app.appId)).toContain('nai.lattice.markets-chart');
  });

  it('rejects opaque, wrong-origin and wrong-path identities without handing out a port', () => {
    const { gateway, frame } = setup();
    gateway.handleMessage(hello(frame, { origin: 'null' }));
    expect(gateway.statusFor(INSTANCE)?.state).toBe('rejected');
    expect(gateway.statusFor(INSTANCE)?.failureClass).toBe('opaque_origin');
    expect(frame.sent).toHaveLength(0);

    const second = setup();
    second.gateway.handleMessage(hello(second.frame, { origin: 'https://evil.example' }));
    expect(second.gateway.statusFor(INSTANCE)?.failureClass).toBe('origin_not_approved');
    expect(second.frame.sent).toHaveLength(0);

    const third = setup();
    third.gateway.handleMessage(
      hello(third.frame, { identityUrl: 'https://fdc3.finos.org/other-app/' }),
    );
    expect(third.gateway.statusFor(INSTANCE)?.failureClass).toBe('url_identity_mismatch');
    expect(third.frame.sent).toHaveLength(0);
  });

  it('performs WCP handshake, identity validation, channels and bidirectional contexts', async () => {
    const { hub, gateway, frame } = setup();
    gateway.handleMessage(hello(frame));
    expect(frame.sent).toHaveLength(1);
    const handshake = frame.sent[0]!.message as { type: string; payload: { fdc3Version: string } };
    expect(handshake.type).toBe('WCP3Handshake');
    expect(handshake.payload.fdc3Version).toBe('3.0.0');
    const remotePort = frame.sent[0]!.transfer?.[0] as MessagePort;
    expect(remotePort).toBeDefined();
    const received: Array<Record<string, unknown>> = [];
    remotePort.onmessage = (event) => received.push(event.data as Record<string, unknown>);
    remotePort.start();

    remotePort.postMessage(
      message('WCP4ValidateAppIdentity', {
        actualUrl: APP_URL,
        identityUrl: APP_URL,
        instanceUuid: INSTANCE,
        instanceId: INSTANCE,
      }),
    );
    await waitFor(() => gateway.statusFor(INSTANCE)?.state === 'connected');
    await waitFor(() =>
      received.some((entry) => entry['type'] === 'WCP5ValidateAppIdentityResponse'),
    );

    remotePort.postMessage(message('getInfoRequest', {}));
    await waitFor(() => received.some((entry) => entry['type'] === 'getInfoResponse'));
    const info = received.find((entry) => entry['type'] === 'getInfoResponse') as {
      payload: { implementationMetadata: { provider: string } };
    };
    expect(info.payload.implementationMetadata.provider).toBe('NAI Lattice');

    remotePort.postMessage(message('getUserChannelsRequest', {}));
    await waitFor(() => received.some((entry) => entry['type'] === 'getUserChannelsResponse'));
    const channels = received.find((entry) => entry['type'] === 'getUserChannelsResponse') as {
      payload: { userChannels: Array<{ id: string }> };
    };
    expect(
      channels.payload.userChannels.some((channel) => channel.id === NAI_LATTICE_USER_CHANNEL),
    ).toBe(true);

    remotePort.postMessage(
      message('joinUserChannelRequest', { channelId: NAI_LATTICE_USER_CHANNEL }),
    );
    await waitFor(() =>
      (gateway.statusFor(INSTANCE)?.channels ?? []).includes(NAI_LATTICE_USER_CHANNEL),
    );

    remotePort.postMessage(
      message('addContextListenerRequest', {
        channelId: NAI_LATTICE_USER_CHANNEL,
        contextType: 'fdc3.instrument',
      }),
    );
    await waitFor(() => received.some((entry) => entry['type'] === 'addContextListenerResponse'));

    remotePort.postMessage(
      message('broadcastRequest', {
        channelId: NAI_LATTICE_USER_CHANNEL,
        context: { type: 'fdc3.instrument', id: { ticker: 'AAPL' }, name: 'Apple' },
      }),
    );
    await waitFor(() => hub.getCurrentContext('fdc3.instrument') !== null);
    expect((hub.getCurrentContext('fdc3.instrument') as Context)['id']).toEqual({ ticker: 'AAPL' });
    expect(
      hub.getCurrentContextWithMetadata('fdc3.instrument')?.metadata.source.appId,
    ).toBe('fdc3-workbench');

    hub.broadcast(
      { type: 'fdc3.instrument', id: { ticker: 'MSFT' }, name: 'Microsoft' },
      { source: { appId: 'nai.lattice.markets-watchlist' } },
    );
    await waitFor(() =>
      received.some(
        (entry) =>
          entry['type'] === 'broadcastEvent' &&
          (entry['payload'] as { context?: { id?: { ticker?: string } } })?.context?.id?.ticker ===
            'MSFT',
      ),
    );
    const localToRemote = received.find(
      (entry) =>
        entry['type'] === 'broadcastEvent' &&
        (entry['payload'] as { context?: { id?: { ticker?: string } } })?.context?.id?.ticker ===
          'MSFT',
    ) as { payload: { metadata: { source: { appId: string } } } };
    expect(localToRemote.payload.metadata.source.appId).toBe('nai.lattice.markets-watchlist');
  });

  it('resolves a standard ViewChart intent into the local hub and returns a result context', async () => {
    const { hub, gateway, frame } = setup();
    hub.registerIntentHandler('nai.lattice.markets-chart', (_intent, context) => ({
      schema: 'nai.lattice.test.result.v1',
      ticker: (context['id'] as { ticker?: string } | undefined)?.ticker ?? null,
    }));
    gateway.handleMessage(hello(frame));
    const remotePort = frame.sent[0]!.transfer?.[0] as MessagePort;
    expect(remotePort).toBeDefined();
    const received: Array<Record<string, unknown>> = [];
    remotePort.onmessage = (event) => received.push(event.data as Record<string, unknown>);
    remotePort.start();
    remotePort.postMessage(
      message('WCP4ValidateAppIdentity', {
        actualUrl: APP_URL,
        identityUrl: APP_URL,
        instanceUuid: INSTANCE,
        instanceId: INSTANCE,
      }),
    );
    await waitFor(() => gateway.statusFor(INSTANCE)?.state === 'connected');

    remotePort.postMessage(
      message('raiseIntentRequest', {
        intent: 'ViewChart',
        context: { type: 'fdc3.instrument', id: { ticker: 'NVDA' }, name: 'NVIDIA' },
      }),
    );
    await waitFor(() => received.some((entry) => entry['type'] === 'raiseIntentResponse'));
    const response = received.find((entry) => entry['type'] === 'raiseIntentResponse') as {
      payload: { intentResolution?: { source: { appId: string } } };
    };
    expect(response.payload.intentResolution?.source.appId).toBe('nai.lattice.markets-chart');

    await waitFor(() => received.some((entry) => entry['type'] === 'raiseIntentResultResponse'));
    const result = received.find((entry) => entry['type'] === 'raiseIntentResultResponse') as {
      payload: { intentResult?: { context?: { type?: string; ticker?: string } } };
    };
    expect(result.payload.intentResult?.context?.ticker).toBe('NVDA');
  });

  it('rejects a stale WCP4 instance and disconnects on revocation', async () => {
    const { gateway, frame } = setup();
    gateway.handleMessage(hello(frame));
    const remotePort = frame.sent[0]!.transfer?.[0] as MessagePort;
    const received: Array<Record<string, unknown>> = [];
    remotePort.onmessage = (event) => received.push(event.data as Record<string, unknown>);
    remotePort.start();
    remotePort.postMessage(
      message('WCP4ValidateAppIdentity', {
        actualUrl: APP_URL,
        identityUrl: APP_URL,
        instanceUuid: 'stale-instance',
      }),
    );
    await waitFor(() => gateway.statusFor(INSTANCE)?.state === 'rejected');
    expect(gateway.statusFor(INSTANCE)?.failureClass).toBe('stale_instance');
    expect(
      received.some((entry) => entry['type'] === 'WCP5ValidateAppIdentityFailedResponse'),
    ).toBe(true);

    gateway.revoke(INSTANCE, 'test_revoke');
    expect(gateway.statusFor(INSTANCE)).toBeNull();
  });

  it('invalidates the old generation when a workspace transition recreates the frame', async () => {
    const { gateway, frame } = setup();
    gateway.handleMessage(hello(frame));
    const firstPort = frame.sent[0]!.transfer?.[0] as MessagePort;
    firstPort.start();
    firstPort.postMessage(
      message('WCP4ValidateAppIdentity', {
        actualUrl: APP_URL,
        identityUrl: APP_URL,
        instanceUuid: INSTANCE,
        instanceId: INSTANCE,
      }),
    );
    await waitFor(() => gateway.statusFor(INSTANCE)?.state === 'connected');

    const nextFrame = new FakeFrame();
    const recreated = gateway.attachFrame(APPROVED, nextFrame);
    expect(recreated?.state).toBe('pending');
    expect(recreated?.generation).toBe(0);

    // A stale component unmount must not revoke the newly attached frame.
    gateway.detachFrame(INSTANCE, frame);
    expect(gateway.statusFor(INSTANCE)).not.toBeNull();

    gateway.handleMessage(hello(nextFrame));
    expect(nextFrame.sent).toHaveLength(1);
    const secondPort = nextFrame.sent[0]!.transfer?.[0] as MessagePort;
    secondPort.start();
    secondPort.postMessage(
      message('WCP4ValidateAppIdentity', {
        actualUrl: APP_URL,
        identityUrl: APP_URL,
        instanceUuid: INSTANCE,
        instanceId: INSTANCE,
      }),
    );
    await waitFor(() => gateway.statusFor(INSTANCE)?.state === 'connected');
    expect(gateway.statusFor(INSTANCE)?.generation).toBe(1);

    gateway.detachFrame(INSTANCE, nextFrame);
    expect(gateway.statusFor(INSTANCE)).toBeNull();
    expect(gateway.instanceIds()).not.toContain(INSTANCE);
  });

  it('reconciles orphaned instances after a layout restore without touching local apps', () => {
    const { gateway } = setup();
    gateway.attachFrame(APPROVED_B, new FakeFrame());
    expect(gateway.instanceIds()).toEqual([INSTANCE, INSTANCE_B]);

    const removed = gateway.reconcileInstances([INSTANCE]);
    expect(removed).toEqual([INSTANCE_B]);
    expect(gateway.statusFor(INSTANCE)).not.toBeNull();
    expect(gateway.statusFor(INSTANCE_B)).toBeNull();

    expect(gateway.reconcileInstances([])).toEqual([INSTANCE]);
    expect(gateway.instanceIds()).toEqual([]);
  });

  it('ignores the initial frame load race and disconnects only on a real reload', async () => {
    const { gateway, frame } = setup();
    gateway.handleMessage(hello(frame));
    const remotePort = frame.sent[0]!.transfer?.[0] as MessagePort;
    remotePort.start();
    remotePort.postMessage(
      message('WCP4ValidateAppIdentity', {
        actualUrl: APP_URL,
        identityUrl: APP_URL,
        instanceUuid: INSTANCE,
        instanceId: INSTANCE,
      }),
    );
    await waitFor(() => gateway.statusFor(INSTANCE)?.state === 'connected');

    // A load event can arrive after the handshake; it is still the initial load.
    gateway.handleFrameLoad(INSTANCE);
    expect(gateway.statusFor(INSTANCE)?.state).toBe('connected');

    // The next load is a real navigation/reload and must invalidate the port.
    gateway.handleFrameLoad(INSTANCE);
    expect(gateway.statusFor(INSTANCE)?.state).toBe('pending');
  });
});


