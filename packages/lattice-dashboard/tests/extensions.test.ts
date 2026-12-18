import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ExtensionCatalog } from '../src/extensions/catalog';
import {
  ExtensionBridge,
  type AiopsProvider,
  type HostMetricsProvider,
} from '../src/extensions/bridge';
import { ExtensionTelemetryBus } from '../src/extensions/telemetry-bus';
import {
  defaultModuleConfig,
  validateConfigValues,
  validateManifest,
  type ExtensionManifest,
} from '../src/extensions/manifest';
import { LatticeInteropHub } from '../src/interop/hub';
import type { HostMetrics } from '../src/host/host-metrics';
import { SignalClient } from '../src/signal/client';
import { normalizeTickerConfig } from '../src/ticker/config';
import { toPublicConfig, type TickerPublicState } from '../src/ticker/public';
import type { DirectoryApp } from '../src/extensions/contracts';
import type { QueryClient } from '../src/query/client';
import type { TelemetryFeed } from '../src/telemetry/feed';
import type { LogRecord } from '../src/telemetry/types';
import {
  decodeWorkspace,
  isExtensionModuleParams,
  nextExtensionInstanceId,
  validateLayout,
  WORKSPACE_VERSION,
  type ExtensionModuleParams,
} from '../src/workspace/schema';

const HASH = 'a'.repeat(64);

const AIOPS_REQUEST = {
  schema: 'nai.npilot.aiops.v1',
  product: 'lusi',
  skill: 'lusi-aiops',
  intent: 'diagnose',
  prompt: 'Why is the LUSI v1 lane unavailable?',
  context: {
    schema: 'nai.lusi.aiops.context.v1',
    product: 'lusi',
    version: '0.8.1.dev0',
    state: 'degraded',
    lanes: {
      'lusi-v1': {
        available: false,
        model: 'lusi-v1',
        device: 'gpu:0',
        backend: 'vulkan',
        detail: 'lane is not published',
      },
    },
    discoveryPath: 'C:\\LUSI\\models',
    sampledAt: 1_800_000_000_000,
    diagnosis: ['v1 lane is not published by the engine'],
  },
} as const;

function rawManifest(overrides: Record<string, unknown> = {}): unknown {
  return {
    schema: 'nai.module.v1',
    id: 'nai.test.module',
    name: 'Test Module',
    description: 'test extension',
    version: '1.0.0',
    vendor: { id: 'nanotrik', name: 'NANOTRIK.AI' },
    product: 'test',
    minLatticeVersion: '0.1.0',
    entry: 'index.html',
    integrity: { algorithm: 'sha256', files: { 'index.html': HASH } },
    themeContract: 'nai.theme.v1',
    minSize: { width: 320, height: 240 },
    capabilities: ['telemetry.read', 'telemetry.subscribe', 'fdc3.broadcast', 'fdc3.intent', 'investigation.read', 'investigation.control', 'workspace.config', 'catalog.open', 'ticker.read', 'ticker.control', 'host.metrics.read', 'aiops.request'],
    fdc3: {
      contexts: { publishes: ['nai.test.pulse'], subscribes: ['nai.lattice.time-range'] },
      intents: { raises: ['InspectModel'], handles: ['InspectCache'] },
    },
    dataSources: [{ id: 'lattice.telemetry', required: true }],
    lifecycle: { activation: 'lazy' },
    config: {
      schema: {
        type: 'object',
        properties: {
          window: { type: 'enum', title: 'Window', values: ['5m', '15m'], default: '15m' },
          show: { type: 'boolean', title: 'Show', default: true },
          provider: { type: 'string', title: 'Provider', default: '', maxLength: 40 },
        },
        additionalProperties: false,
      },
    },
    ...overrides,
  };
}

function manifest(): ExtensionManifest {
  const validated = validateManifest(rawManifest());
  if (!validated.ok) throw new Error(validated.errors.join(', '));
  return validated.manifest;
}

function extensionApp(): DirectoryApp {
  return {
    appId: 'nai.test.module',
    name: 'Test Module',
    title: 'Test Module',
    version: '0.1.0',
    vendor: { id: 'nanotrik', name: 'NANOTRIK.AI' },
    kind: 'extension',
    moduleVersion: '1.0.0',
    intents: ['InspectCache'],
    contexts: { publishes: ['nai.test.pulse'], subscribes: ['nai.lattice.time-range'] },
    capabilities: ['telemetry.read', 'fdc3.broadcast', 'fdc3.intent'],
    available: true,
  };
}

function record(overrides: Partial<LogRecord> = {}): LogRecord {
  return {
    runtime_sequence: 1,
    timestamp_utc_ms: 1_764_000_000_000,
    level: 'info',
    component: 'lusi.fabric',
    trace_id: 'trace-1',
    message: 'inference.completed',
    payload: { source: 'lusi', event: { eventType: 'inference.completed' } },
    ...overrides,
  };
}

function fakeHostWindow(): Window {
  const style: string[] & { getPropertyValue?: (name: string) => string } = ['--nai-bg', '--nai-accent'];
  style.getPropertyValue = (name: string) => (name === '--nai-bg' ? '#0a0d12' : '#19c2d8');
  return {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    getComputedStyle: vi.fn(() => style),
    document: { documentElement: {} },
  } as unknown as Window;
}

function fakeBus(): ExtensionTelemetryBus {
  const feed = {
    ingestedCursor: 10,
    oldestSeq: 1,
    connection: { value: 'live' },
    subscribe: () => () => {},
    snapshotAfter: () => [record()],
  };
  return new ExtensionTelemetryBus(feed as never);
}

function fakeQuery(): QueryClient {
  return {
    fetchPage: async () => ({ hits: [], hasMore: false, nextAfter: null, exhausted: true, budgetHit: false }),
  } as unknown as QueryClient;
}

describe('nai.module.v1 manifest', () => {
  it('accepts a complete manifest and derives defaults', () => {
    const validated = validateManifest(rawManifest());
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    expect(validated.manifest.id).toBe('nai.test.module');
    expect(defaultModuleConfig(validated.manifest)).toEqual({ window: '15m', show: true, provider: '' });
    const config = validateConfigValues(validated.manifest.config!.schema, { window: '5m' });
    expect(config.ok).toBe(true);
    if (config.ok) expect(config.config).toEqual({ window: '5m', show: true, provider: '' });
  });

  it('rejects an unknown capability instead of granting it', () => {
    const validated = validateManifest(rawManifest({ capabilities: ['telemetry.read', 'root.everything'] }));
    expect(validated.ok).toBe(false);
    if (!validated.ok) expect(validated.errors.join(' ')).toContain('unknown capability');
  });

  it('rejects a traversal entry and an unhashed entry', () => {
    const traversal = validateManifest(rawManifest({ entry: '../index.html' }));
    expect(traversal.ok).toBe(false);
    const unhashed = validateManifest(
      rawManifest({ integrity: { algorithm: 'sha256', files: { 'other.html': HASH } } }),
    );
    expect(unhashed.ok).toBe(false);
    if (!unhashed.ok) expect(unhashed.errors.join(' ')).toContain('entry must be listed');
  });

  it('rejects configuration values outside the declared schema', () => {
    const validated = validateManifest(rawManifest());
    if (!validated.ok) throw new Error('manifest should validate');
    const config = validateConfigValues(validated.manifest.config!.schema, { window: '24h' });
    expect(config.ok).toBe(false);
    if (!config.ok) expect(config.errors[0]).toContain('must be one of');
  });

  it('accepts tab artwork variants only when each path is hashed', () => {
    const validated = validateManifest(
      rawManifest({
        branding: {
          tabArtwork: {
            default: 'branding/tab.png',
            light: 'branding/tab-light.webp',
            dark: 'branding/tab-dark.svg',
          },
        },
        integrity: {
          algorithm: 'sha256',
          files: {
            'index.html': HASH,
            'branding/tab.png': HASH,
            'branding/tab-light.webp': HASH,
            'branding/tab-dark.svg': HASH,
          },
        },
      }),
    );
    expect(validated.ok).toBe(true);
    if (validated.ok) {
      expect(validated.manifest.branding?.tabArtwork?.default).toBe('branding/tab.png');
      expect(validated.manifest.branding?.tabArtwork?.light).toBe('branding/tab-light.webp');
      expect(validated.manifest.branding?.tabArtwork?.dark).toBe('branding/tab-dark.svg');
    }

    const unhashed = validateManifest(
      rawManifest({ branding: { tabArtwork: { default: 'branding/tab.png' } } }),
    );
    expect(unhashed.ok).toBe(false);
    if (!unhashed.ok) expect(unhashed.errors.join(' ')).toContain('integrity.files');

    const jpeg = validateManifest(
      rawManifest({
        branding: { tabArtwork: { default: 'branding/tab.jpg' } },
        integrity: {
          algorithm: 'sha256',
          files: { 'index.html': HASH, 'branding/tab.jpg': HASH },
        },
      }),
    );
    expect(jpeg.ok).toBe(false);
    if (!jpeg.ok) expect(jpeg.errors.join(' ')).toContain('transparent');

    const unknownVariant = validateManifest(
      rawManifest({
        branding: { tabArtwork: { default: 'branding/tab.png', hover: 'branding/tab.png' } },
        integrity: {
          algorithm: 'sha256',
          files: { 'index.html': HASH, 'branding/tab.png': HASH },
        },
      }),
    );
    expect(unknownVariant.ok).toBe(false);
    if (!unknownVariant.ok) expect(unknownVariant.errors.join(' ')).toContain('unsupported variant');
  });
});

describe('extension catalog', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  function response(modules: unknown[], state = 'ready', host: unknown = defaultHost()): Response {
    return {
      ok: true,
      json: async () => ({
        schema: 'nai.extensions.catalog.v1',
        state,
        host,
        identities: {},
        modules,
      }),
    } as unknown as Response;
  }

  function defaultHost(version = '0.1.5'): Record<string, unknown> {
    return {
      version,
      dashboardVersion: '0.1.0',
      sdk: { protocol: 'nai.module.sdk.v1', version: 1 },
      manifestSchema: 'nai.module.v1',
      capabilities: ['extensions_api', 'fabric_log_projection'],
      protocolMin: 1,
      protocolMax: 1,
      storageSchema: 1,
    };
  }

  function hostModule(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      id: 'nai.test.module',
      version: '1.0.0',
      name: 'Test Module',
      vendor: 'NANOTRIK.AI',
      product: 'test',
      entryUrl: '/lattice/extensions/nai.test.module/1.0.0/index.html',
      manifestSha256: 'b'.repeat(64),
      installedAtUnixMs: 1_764_000_000_000,
      loadable: true,
      error: null,
      compatibility: {
        state: 'compatible',
        reason: null,
        source: 'host',
        hostVersion: '0.1.5',
        requiredHostVersion: '0.1.0',
        sdk: {
          hostProtocol: 'nai.module.sdk.v1',
          hostVersion: 1,
          requiredProtocol: 'nai.module.sdk.v1',
          requiredMinVersion: 1,
        },
        missingCapabilities: [],
      },
      integrity: { algorithm: 'sha256', verified: true, filesChecked: 1, filesDeclared: 1 },
      publisher: {
        verified: true,
        keyId: 'test-publisher-2026',
        vendorId: 'nanotrik',
        error: null,
      },
      manifest: rawManifest(),
      ...overrides,
    };
  }

  it('merges installed extensions with built-ins and exposes loadable state', async () => {
    const fetchImpl = vi.fn(async () => response([hostModule()]));
    const catalog = new ExtensionCatalog({ fetchImpl: fetchImpl as unknown as typeof fetch });
    await catalog.refresh();
    expect(catalog.catalogState.value).toBe('ready');
    expect(catalog.builtins.value.length).toBeGreaterThan(5);
    expect(catalog.extensions.value).toHaveLength(1);
    const module = catalog.extensions.value[0];
    expect(module.loadable).toBe(true);
    expect(module.integrity.verified).toBe(true);
    expect(catalog.directoryApps().some((app) => app.appId === 'nai.test.module')).toBe(true);
  });

  it('makes a failed integrity result and an incompatible version unloadable', async () => {
    const fetchImpl = vi.fn(async () =>
      response([
        hostModule({
          id: 'nai.broken.module',
          integrity: { algorithm: 'sha256', verified: false, filesChecked: 0, filesDeclared: 1 },
          loadable: false,
          error: 'tampered file',
          manifest: rawManifest({ id: 'nai.broken.module' }),
        }),
        hostModule({
          id: 'nai.future.module',
          loadable: false,
          compatibility: {
            state: 'incompatible',
            reason: 'requires NAI Lattice 9.0.0 or newer',
            source: 'host',
            hostVersion: '0.1.5',
            requiredHostVersion: '9.0.0',
            sdk: {
              hostProtocol: 'nai.module.sdk.v1',
              hostVersion: 1,
              requiredProtocol: 'nai.module.sdk.v1',
              requiredMinVersion: 1,
            },
            missingCapabilities: [],
          },
          manifest: rawManifest({ id: 'nai.future.module', minLatticeVersion: '9.0.0' }),
        }),
      ]),
    );
    const catalog = new ExtensionCatalog({ fetchImpl: fetchImpl as unknown as typeof fetch });
    await catalog.refresh();
    const broken = catalog.extensions.value.find((module) => module.id === 'nai.broken.module');
    const future = catalog.extensions.value.find((module) => module.id === 'nai.future.module');
    expect(broken?.loadable).toBe(false);
    expect(broken?.unavailableReason).toContain('tampered');
    expect(future?.loadable).toBe(false);
    expect(future?.unavailableReason).toContain('requires NAI Lattice');
  });

  it('persists profile enable state and validates profile configuration', async () => {
    const fetchImpl = vi.fn(async () => response([hostModule()]));
    const catalog = new ExtensionCatalog({ fetchImpl: fetchImpl as unknown as typeof fetch });
    await catalog.refresh();
    const module = catalog.extensions.value[0];
    expect(catalog.isEnabled(module)).toBe(true);
    catalog.setEnabled(module, false);
    expect(catalog.extensions.value[0].loadable).toBe(false);
    expect(catalog.extensions.value[0].unavailableReason).toContain('disabled');
    expect(JSON.parse(localStorage.getItem('nai.lattice.extensions.profile.v1') ?? '{}').disabled).toBeTruthy();
    catalog.setEnabled(module, true);
    expect(catalog.setConfig(module, { window: '5m' })).toBeNull();
    expect(catalog.configFor(module)).toEqual({ window: '5m', show: true, provider: '' });
    expect(catalog.setConfig(module, { window: '24h' })).toContain('must be one of');
  });

  it('uses the host decision for host 0.1.5 with dashboard 0.1.0', async () => {
    const fetchImpl = vi.fn(async () =>
      response([
        hostModule({
          manifest: rawManifest({ minLatticeVersion: '0.1.5' }),
        }),
      ]),
    );
    const catalog = new ExtensionCatalog({ fetchImpl: fetchImpl as unknown as typeof fetch });
    await catalog.refresh();
    const module = catalog.extensions.value[0];
    expect(module.compatibility.state).toBe('compatible');
    expect(module.compatibility.hostVersion).toBe('0.1.5');
    expect(module.compatibility.frontendSdkCompatible).toBe(true);
    expect(module.loadable).toBe(true);
    expect(catalog.host.value?.version).toBe('0.1.5');
    expect(catalog.host.value?.dashboardVersion).toBe('0.1.0');
  });

  it('reports host 0.1.4 as incompatible for minimum host 0.1.5', async () => {
    const fetchImpl = vi.fn(async () =>
      response(
        [
          hostModule({
            loadable: false,
            compatibility: {
              state: 'incompatible',
              reason: 'native host 0.1.4 is older than required 0.1.5',
              source: 'host',
              hostVersion: '0.1.4',
              requiredHostVersion: '0.1.5',
              sdk: null,
              missingCapabilities: [],
            },
            manifest: rawManifest({ minLatticeVersion: '0.1.5' }),
          }),
        ],
        'ready',
        defaultHost('0.1.4'),
      ),
    );
    const catalog = new ExtensionCatalog({ fetchImpl: fetchImpl as unknown as typeof fetch });
    await catalog.refresh();
    const module = catalog.extensions.value[0];
    expect(module.compatibility.state).toBe('incompatible');
    expect(module.compatible).toBe(false);
    expect(module.loadable).toBe(false);
    expect(module.unavailableReason).toContain('older than required');
  });

  it('reports an unsupported SDK requirement consistently on host and frontend', async () => {
    const manifest = rawManifest({
      sdk: { protocol: 'nai.module.sdk.v1', minVersion: 2 },
    });
    const fetchImpl = vi.fn(async () =>
      response([
        hostModule({
          loadable: false,
          manifest,
          compatibility: {
            state: 'incompatible',
            reason: 'extension requires SDK version 2 but host supports 1',
            source: 'host',
            hostVersion: '0.1.5',
            requiredHostVersion: '0.1.0',
            sdk: {
              hostProtocol: 'nai.module.sdk.v1',
              hostVersion: 1,
              requiredProtocol: 'nai.module.sdk.v1',
              requiredMinVersion: 2,
            },
            missingCapabilities: [],
          },
        }),
      ]),
    );
    const catalog = new ExtensionCatalog({ fetchImpl: fetchImpl as unknown as typeof fetch });
    await catalog.refresh();
    const module = catalog.extensions.value[0];
    expect(module.compatibility.state).toBe('incompatible');
    expect(module.compatibility.frontendSdkCompatible).toBe(false);
    expect(module.compatible).toBe(false);
    expect(module.loadable).toBe(false);
    expect(module.unavailableReason).toContain('SDK');
  });

  it('keeps a publisher failure unloadable even when host and SDK are compatible', async () => {
    const fetchImpl = vi.fn(async () =>
      response([
        hostModule({
          loadable: false,
          error: 'publisher signature does not verify',
          publisher: {
            verified: false,
            keyId: 'test-publisher-2026',
            vendorId: 'nanotrik',
            error: 'publisher signature does not verify',
          },
        }),
      ]),
    );
    const catalog = new ExtensionCatalog({ fetchImpl: fetchImpl as unknown as typeof fetch });
    await catalog.refresh();
    const module = catalog.extensions.value[0];
    expect(module.compatibility.state).toBe('compatible');
    expect(module.publisher.verified).toBe(false);
    expect(module.loadable).toBe(false);
    expect(module.unavailableReason).toContain('publisher');
  });

  it('surfaces a missing required host capability as explicit incompatibility', async () => {
    const fetchImpl = vi.fn(async () =>
      response([
        hostModule({
          loadable: false,
          compatibility: {
            state: 'incompatible',
            reason: 'required host capabilities are unavailable: gpu.metrics',
            source: 'host',
            hostVersion: '0.1.5',
            requiredHostVersion: '0.1.0',
            sdk: null,
            missingCapabilities: ['gpu.metrics'],
          },
          manifest: rawManifest({ requiresHostCapabilities: ['gpu.metrics'] }),
        }),
      ]),
    );
    const catalog = new ExtensionCatalog({ fetchImpl: fetchImpl as unknown as typeof fetch });
    await catalog.refresh();
    const module = catalog.extensions.value[0];
    expect(module.compatibility.state).toBe('incompatible');
    expect(module.compatibility.missingCapabilities).toEqual(['gpu.metrics']);
    expect(module.loadable).toBe(false);
  });

  it('does not fabricate compatibility when the host identity is unavailable', async () => {
    const fetchImpl = vi.fn(async () =>
      response(
        [
          hostModule({
            compatibility: undefined,
            manifest: rawManifest({ minLatticeVersion: '0.1.5' }),
          }),
        ],
        'ready',
        null,
      ),
    );
    const catalog = new ExtensionCatalog({ fetchImpl: fetchImpl as unknown as typeof fetch });
    await catalog.refresh();
    expect(catalog.host.value).toBeNull();
    const module = catalog.extensions.value[0];
    expect(module.compatibility.state).toBe('unresolved');
    expect(module.compatible).toBe(false);
    expect(module.loadable).toBe(false);
    expect(module.unavailableReason).toContain('compatibility');
  });

  it('resolves versions semantically and respects an explicit active pin', async () => {
    const id = 'nai.multi.module';
    const at = (version: string) =>
      hostModule({
        id,
        version,
        manifest: rawManifest({ id, version }),
      });
    const fetchImpl = vi.fn(async () => response([at('1.9.0'), at('1.10.0')]));
    const catalog = new ExtensionCatalog({ fetchImpl: fetchImpl as unknown as typeof fetch });
    await catalog.refresh();
    expect(catalog.versionsFor(id).map((module) => module.version)).toEqual(['1.10.0', '1.9.0']);
    expect(catalog.recommendedVersionFor(id)?.version).toBe('1.10.0');
    expect(catalog.findExtensionById(id)?.version).toBe('1.10.0');
    expect(catalog.directoryApps().filter((app) => app.appId === id)).toHaveLength(1);
    expect(catalog.directoryApps().find((app) => app.appId === id)?.moduleVersion).toBe('1.10.0');

    expect(catalog.setActiveVersion(id, '1.9.0')).toBeNull();
    expect(catalog.findExtensionById(id)?.version).toBe('1.9.0');
    expect(JSON.parse(localStorage.getItem('nai.lattice.extensions.profile.v1') ?? '{}').active[id]).toBe('1.9.0');
    expect(catalog.recommendedUpgradeFor(id, '1.9.0')?.version).toBe('1.10.0');
    expect(catalog.rollbackVersionFor(id, '1.10.0')?.version).toBe('1.9.0');
  });

  it('migrates instance configuration to a target schema without carrying unknown keys', async () => {
    const target = hostModule({
      version: '1.10.0',
      manifest: rawManifest({ version: '1.10.0' }),
      compatibility: {
        state: 'compatible',
        reason: null,
        source: 'host',
        hostVersion: '0.1.5',
        requiredHostVersion: '0.1.0',
        sdk: null,
        missingCapabilities: [],
      },
    });
    const fetchImpl = vi.fn(async () => response([target]));
    const catalog = new ExtensionCatalog({ fetchImpl: fetchImpl as unknown as typeof fetch });
    await catalog.refresh();
    const module = catalog.extensions.value[0];
    expect(catalog.migrateConfigFor(module, { window: '5m', removed: 'x' })).toEqual({
      window: '5m',
      show: true,
      provider: '',
    });
  });
});

describe('local FDC3 hub', () => {
  it('delivers typed and wildcard contexts, and suppresses external echo', () => {
    const hub = new LatticeInteropHub();
    const typed: string[] = [];
    const wildcard: string[] = [];
    hub.addContextListener('nai.test.pulse', (context) => typed.push(String(context['value'])));
    hub.addContextListener(null, (context) => wildcard.push(context.type));
    hub.setExternalBroadcast((context) => hub.receiveExternal(context));
    hub.broadcast({ type: 'nai.test.pulse', value: 'one' });
    expect(typed).toEqual(['one']);
    expect(wildcard).toEqual(['nai.test.pulse']);
  });

  it('resolves intents through the directory and queues them until a handler appears', async () => {
    const hub = new LatticeInteropHub();
    hub.setDirectoryProvider(() => [extensionApp()]);
    const opener = vi.fn();
    hub.registerOpener('nai.test.module', opener);
    const resolution = await hub.raiseIntent('InspectCache', { type: 'nai.cyberlukes-beehive.cache', field: 'hit' });
    expect(opener).toHaveBeenCalledTimes(1);
    expect(resolution.source.appId).toBe('nai.test.module');
    const received: string[] = [];
    hub.registerIntentHandler('nai.test.module', (intent, context) => {
      received.push(intent + ':' + String(context['field']));
    });
    await Promise.resolve();
    expect(received).toEqual(['InspectCache:hit']);
  });

  it('broadcasts a bounded investigation window and rejects invalid ranges', () => {
    const hub = new LatticeInteropHub();
    const windows: string[] = [];
    hub.onWindow((window) => windows.push(`${window.mode}:${window.sinceMs}:${window.untilMs}`));
    hub.setWindow({ mode: 'fixed', sinceMs: 1000, untilMs: 5000, preset: 'CUSTOM' });
    expect(windows).toEqual(['fixed:1000:5000']);
    expect(() => hub.setWindow({ mode: 'fixed', sinceMs: 5000, untilMs: 1000 })).toThrow(/invalid investigation window/);
  });
});

describe('extension telemetry bus', () => {
  it('opens exactly one feed subscription and fans out to many module sinks', () => {
    let cursor = 0;
    let listener: (() => void) | null = null;
    let subscribes = 0;
    const feed = {
      get ingestedCursor() {
        return cursor;
      },
      oldestSeq: 1,
      connection: { value: 'live' },
      subscribe: (fn: () => void) => {
        subscribes += 1;
        listener = fn;
        return () => {};
      },
      snapshotAfter: (after: number) => (after === 0 ? [record({ runtime_sequence: 1 })] : []),
    } as unknown as TelemetryFeed;
    const bus = new ExtensionTelemetryBus(feed);
    const a: number[] = [];
    const b: number[] = [];
    bus.register((records) => a.push(records[0].runtime_sequence));
    bus.register((records) => b.push(records[0].runtime_sequence));
    expect(subscribes).toBe(1);
    cursor = 1;
    if (listener !== null) (listener as () => void)();
    expect(a).toEqual([1]);
    expect(b).toEqual([1]);
    bus.dispose();
  });

  it('fans out 24 module sinks through one feed subscription', () => {
    let cursor = 0;
    let listener: (() => void) | null = null;
    let subscribes = 0;
    const feed = {
      get ingestedCursor() {
        return cursor;
      },
      oldestSeq: 1,
      connection: { value: 'live' },
      subscribe: (fn: () => void) => {
        subscribes += 1;
        listener = fn;
        return () => {};
      },
      snapshotAfter: (after: number) => (after === 0 ? [record({ runtime_sequence: 1 })] : []),
    } as unknown as TelemetryFeed;
    const bus = new ExtensionTelemetryBus(feed);
    const received = Array.from({ length: 24 }, () => 0);
    received.forEach((_value, index) => {
      bus.register((records) => {
        received[index] += records.length;
      });
    });
    expect(subscribes).toBe(1);
    cursor = 1;
    if (listener !== null) (listener as () => void)();
    expect(received.every((count) => count === 1)).toBe(true);
    bus.dispose();
  });

  it('reports a gap when the bounded ring advanced past the sink', () => {
    let cursor = 0;
    let listener: (() => void) | null = null;
    const feed = {
      get ingestedCursor() {
        return cursor;
      },
      oldestSeq: 5,
      connection: { value: 'live' },
      subscribe: (fn: () => void) => {
        listener = fn;
        return () => {};
      },
      snapshotAfter: (after: number) => (after === 0 ? [record({ runtime_sequence: 6 })] : []),
    } as unknown as TelemetryFeed;
    const bus = new ExtensionTelemetryBus(feed);
    let gapSeen = false;
    bus.register((_records, gap) => {
      gapSeen = gap;
    });
    cursor = 6;
    if (listener !== null) (listener as () => void)();
    expect(gapSeen).toBe(true);
    bus.dispose();
  });
});

describe('sandbox bridge', () => {
  function makeBridge(
    capabilities?: string[],
    queryClientOverride?: QueryClient,
    handshake = true,
    providers?: { hostMetrics?: HostMetricsProvider; aiops?: AiopsProvider },
  ) {
    const baseManifest = manifest();
    const bridgeManifest = capabilities === undefined
      ? baseManifest
      : {
          ...baseManifest,
          capabilities: baseManifest.capabilities.filter((capability) => capabilities.includes(capability)),
        };
    const posted: Array<Record<string, unknown>> = [];
    const frameWindow = { postMessage: (message: Record<string, unknown>) => posted.push(message) } as unknown as Window;
    const hub = new LatticeInteropHub();
    hub.setDirectoryProvider(() => [extensionApp()]);
    const onState = vi.fn();
    const onConfigSaved = vi.fn();
    const onOpenModule = vi.fn();
    let tickerState: TickerPublicState = {
      schema: 1,
      config: toPublicConfig(normalizeTickerConfig(null)),
      paused: false,
      reducedMotion: false,
      phase: {
        schema: 1,
        epochWallMs: 1_000,
        sharedNowMs: 250,
        quantumMs: 250,
        velocityPxPerSecond: 24,
      },
    };
    const tickerListeners = new Set<(state: TickerPublicState) => void>();
    const ticker = {
      getPublicState: () => tickerState,
      subscribeState: (listener: (state: TickerPublicState) => void) => {
        tickerListeners.add(listener);
        return () => tickerListeners.delete(listener);
      },
      isGlobalPaused: () => tickerState.paused,
      setGlobalPaused: (paused: boolean) => {
        tickerState = { ...tickerState, paused };
        for (const listener of tickerListeners) listener(tickerState);
      },
    };
    const hostWindow = fakeHostWindow();
    const signal = new SignalClient({
      fetchImpl: async () => new Response('', { status: 503 }),
    });
    const bridge = new ExtensionBridge({
      frameWindow,
      hostWindow,
      instanceId: 'nai.test.module@1',
      manifest: bridgeManifest,
      config: { window: '15m', show: true, provider: '' },
      hub,
      telemetry: fakeBus(),
      queryClient: queryClientOverride ?? fakeQuery(),
      ticker,
      signal,
      ...(providers?.hostMetrics !== undefined
        ? { hostMetrics: providers.hostMetrics }
        : {}),
      ...(providers?.aiops !== undefined ? { aiops: providers.aiops } : {}),
      onConfigSaved,
      onOpenModule,
      onState,
    });
    bridge.attach();
    if (handshake) {
      bridge.handleData({
        v: 1,
        kind: 'hello',
        moduleId: 'nai.test.module',
        instanceId: 'nai.test.module@1',
      });
    }
    return {
      bridge,
      posted,
      hub,
      onState,
      onConfigSaved,
      onOpenModule,
      ticker,
      hostWindow,
      frameWindow,
      emitTicker: (next: TickerPublicState) => {
        tickerState = next;
        for (const listener of tickerListeners) listener(next);
      },
    };
  }

  async function request(
    bridge: ExtensionBridge,
    posted: Array<Record<string, unknown>>,
    id: string,
    method: string,
    params?: unknown,
  ): Promise<Record<string, unknown>> {
    bridge.handleData({ v: 1, kind: 'request', id, method, params });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const response = posted.find((message) => message['kind'] === 'response' && message['id'] === id);
    if (response === undefined) throw new Error(`no response for ${id}`);
    return response;
  }

  it('sends an init message with granted capabilities, theme and config', () => {
    const { posted } = makeBridge();
    const init = posted.find((message) => message['kind'] === 'init');
    expect(init).toBeDefined();
    expect(init?.['instanceId']).toBe('nai.test.module@1');
    expect(init?.['capabilities']).toContain('telemetry.read');
    const theme = init?.['theme'] as { tokens: Record<string, string> };
    expect(theme.tokens['--nai-bg']).toBe('#0a0d12');
    expect(init?.['config']).toEqual({ window: '15m', show: true, provider: '' });
    const ticker = init?.['ticker'] as TickerPublicState | undefined;
    expect(ticker?.phase.epochWallMs).toBe(1_000);
    expect(ticker?.config.velocityPxPerSecond).toBe(24);
  });

  it('serves ticker state and global pause over the sandbox bridge', async () => {
    const { bridge, posted, ticker } = makeBridge();
    const state = await request(bridge, posted, 'rt1', 'ticker.state', {});
    expect(state['ok']).toBe(true);
    expect((state['result'] as TickerPublicState).phase.quantumMs).toBe(250);

    const paused = await request(bridge, posted, 'rt2', 'ticker.setPaused', { paused: true });
    expect(paused['ok']).toBe(true);
    expect(paused['result']).toEqual({ paused: true });
    expect(ticker.isGlobalPaused()).toBe(true);

    const event = posted
      .filter((message) => message['kind'] === 'event' && message['event'] === 'ticker')
      .at(-1) as { data?: TickerPublicState } | undefined;
    expect(event?.data?.paused).toBe(true);
  });

  it('denies ticker data and control without the declared capabilities', async () => {
    const { bridge, posted } = makeBridge(['telemetry.read']);
    const state = await request(bridge, posted, 'rt3', 'ticker.state', {});
    expect(state['ok']).toBe(false);
    expect((state['error'] as { code: string }).code).toBe('capability_denied');
    const pause = await request(bridge, posted, 'rt4', 'ticker.setPaused', { paused: true });
    expect(pause['ok']).toBe(false);
    expect((pause['error'] as { code: string }).code).toBe('capability_denied');
    const init = posted.find((message) => message['kind'] === 'init');
    expect(init?.['ticker']).toBeUndefined();
  });

  it('denies a method whose capability was not requested', async () => {
    const { bridge, posted } = makeBridge(['telemetry.read']);
    const response = await request(bridge, posted, 'r1', 'telemetry.subscribe', { filter: {} });
    expect(response['ok']).toBe(false);
    expect((response['error'] as { code: string }).code).toBe('capability_denied');
  });

  it('denies host metrics without the declared capability', async () => {
    const read = vi.fn(async () => ({
      metrics: { schema: 1 } as unknown as HostMetrics,
      fetchedAt: 1,
    }));
    const { bridge, posted } = makeBridge(['telemetry.read'], undefined, true, {
      hostMetrics: { read },
    });
    const response = await request(bridge, posted, 'hm1', 'host.metrics', {});
    expect(response['ok']).toBe(false);
    expect((response['error'] as { code: string }).code).toBe('capability_denied');
    expect(read).not.toHaveBeenCalled();
  });

  it('returns the sanitised host metrics sample with the declared capability', async () => {
    const metrics = { schema: 1 } as unknown as HostMetrics;
    const read = vi.fn(async () => ({ metrics, fetchedAt: 123 }));
    const { bridge, posted } = makeBridge(undefined, undefined, true, {
      hostMetrics: { read },
    });
    const response = await request(bridge, posted, 'hm2', 'host.metrics', {});
    expect(response['ok']).toBe(true);
    expect(response['result']).toMatchObject({ fetchedAt: 123 });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('reports AIOps availability without a capability and gates the request', async () => {
    const aiopsRequest = vi.fn(async () => ({
      status: 'accepted' as const,
      executionId: 'exec-1',
    }));
    const providers = {
      aiops: {
        status: () => ({ available: true, detail: null }),
        request: aiopsRequest,
      },
    };
    const denied = makeBridge(['telemetry.read'], undefined, true, providers);
    const requestDenied = await request(denied.bridge, denied.posted, 'ai1', 'aiops.request', {
      request: AIOPS_REQUEST,
    });
    expect(requestDenied['ok']).toBe(false);
    expect((requestDenied['error'] as { code: string }).code).toBe('capability_denied');
    expect(aiopsRequest).not.toHaveBeenCalled();

    const allowed = makeBridge(undefined, undefined, true, providers);
    const status = await request(allowed.bridge, allowed.posted, 'ai2', 'aiops.status', {});
    expect(status['ok']).toBe(true);
    expect(status['result']).toMatchObject({ available: true });

    const accepted = await request(allowed.bridge, allowed.posted, 'ai3', 'aiops.request', {
      request: AIOPS_REQUEST,
    });
    expect(accepted['ok']).toBe(true);
    expect(accepted['result']).toMatchObject({ status: 'accepted', executionId: 'exec-1' });
    expect(aiopsRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        schema: 'nai.npilot.aiops.v1',
        intent: 'diagnose',
        context: expect.objectContaining({ schema: 'nai.lusi.aiops.context.v1' }),
      }),
    );
  });

  it('rejects an unbounded AIOps request before calling N-Pilot', async () => {
    const aiopsRequest = vi.fn(async () => ({ status: 'accepted' as const }));
    const { bridge, posted } = makeBridge(undefined, undefined, true, {
      aiops: {
        status: () => ({ available: true, detail: null }),
        request: aiopsRequest,
      },
    });
    const response = await request(bridge, posted, 'ai4', 'aiops.request', {
      request: { ...AIOPS_REQUEST, prompt: 'x'.repeat(2_001) },
    });
    expect(response['ok']).toBe(false);
    expect((response['error'] as { code: string }).code).toBe('invalid_params');
    expect(aiopsRequest).not.toHaveBeenCalled();
  });

  it('does not deliver an in-flight result after bridge revocation', async () => {
    let resolveQuery: ((value: unknown) => void) | undefined;
    const pending = new Promise((resolve) => {
      resolveQuery = resolve;
    });
    const query = { fetchPage: () => pending } as unknown as QueryClient;
    const { bridge, posted } = makeBridge(undefined, query);
    bridge.handleData({
      v: 1,
      kind: 'request',
      id: 'rev1',
      method: 'telemetry.query',
      params: { q: '.', limit: 1 },
    });
    bridge.dispose();
    resolveQuery?.({
      hits: [],
      hasMore: false,
      nextAfter: null,
      exhausted: true,
      budgetHit: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const response = posted.find(
      (message) => message['kind'] === 'response' && message['id'] === 'rev1',
    );
    expect(response).toBeUndefined();
  });

  it('denies an undeclared context type and allows a declared one', async () => {
    const { bridge, posted, hub } = makeBridge();
    const denied = await request(bridge, posted, 'r2', 'fdc3.broadcast', {
      context: { type: 'nai.forbidden.context', value: 1 },
    });
    expect(denied['ok']).toBe(false);
    expect((denied['error'] as { code: string }).code).toBe('context_denied');

    const received: string[] = [];
    hub.addContextListener('nai.test.pulse', (context) => received.push(String(context['value'])));
    const allowed = await request(bridge, posted, 'r3', 'fdc3.broadcast', {
      context: { type: 'nai.test.pulse', value: 7 },
    });
    expect(allowed['ok']).toBe(true);
    expect(received).toEqual(['7']);
  });

  it('controls the shared investigation window only with the declared capability', async () => {
    const { bridge, posted, hub } = makeBridge();
    const response = await request(bridge, posted, 'r4', 'investigation.setTimeRange', {
      mode: 'fixed',
      sinceMs: 1_000,
      untilMs: 5_000,
      preset: 'CUSTOM',
    });
    expect(response['ok']).toBe(true);
    expect(hub.getWindow()).toEqual({ mode: 'fixed', sinceMs: 1_000, untilMs: 5_000, preset: 'CUSTOM' });
  });

  it('validates config saves and reports the accepted config', async () => {
    const { bridge, posted, onConfigSaved } = makeBridge();
    const invalid = await request(bridge, posted, 'r5', 'config.save', { config: { window: '24h' } });
    expect(invalid['ok']).toBe(false);
    const valid = await request(bridge, posted, 'r6', 'config.save', {
      config: { window: '5m', show: false, provider: 'lusi' },
    });
    expect(valid['ok']).toBe(true);
    expect(onConfigSaved).toHaveBeenCalledWith({ window: '5m', show: false, provider: 'lusi' });
  });

  it('ignores a message from a different window and rejects oversized payloads', () => {
    const { bridge, posted, hostWindow, frameWindow, onState } = makeBridge(
      undefined,
      undefined,
      false,
    );
    const addEventListener = hostWindow.addEventListener as unknown as {
      mock: { calls: Array<[string, (event: MessageEvent) => void]> };
    };
    const listener = addEventListener.mock.calls.find(([type]) => type === 'message')?.[1];
    expect(listener).toBeDefined();
    const hello = {
      v: 1,
      kind: 'hello',
      moduleId: 'nai.test.module',
      instanceId: 'nai.test.module@1',
    };
    listener?.({ source: {}, data: hello } as MessageEvent);
    expect(posted.some((message) => message['kind'] === 'init')).toBe(false);
    listener?.({ source: frameWindow, data: hello } as MessageEvent);
    expect(posted.some((message) => message['kind'] === 'init')).toBe(true);

    bridge.handleData({
      v: 1,
      kind: 'event',
      event: 'x',
      data: 'x'.repeat(300_000),
    });
    expect(onState).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'degraded',
        detail: expect.stringContaining('exceeds'),
      }),
    );
    bridge.dispose();
  });

  it('reads historical telemetry through the server query client, not the live ring', async () => {
    const fetchPage = vi.fn(async () => ({
      hits: [record({ runtime_sequence: 7, timestamp_utc_ms: 2_000 })],
      hasMore: false,
      nextAfter: null,
      exhausted: true,
      budgetHit: false,
    }));
    const { bridge, posted } = makeBridge(undefined, {
      fetchPage,
    } as unknown as QueryClient);
    const response = await request(bridge, posted, 'r8', 'telemetry.query', {
      sinceMs: 1_000,
      untilMs: 3_000,
      filter: { q: 'inference' },
      limit: 10,
    });
    expect(response['ok']).toBe(true);
    const result = response['result'] as { records: LogRecord[]; complete: boolean };
    expect(result.complete).toBe(true);
    expect(result.records.map((entry) => entry.runtime_sequence)).toEqual([7]);
    expect(fetchPage).toHaveBeenCalledWith(
      expect.objectContaining({ since_ms: 1_000, until_ms: 3_000, q: 'inference' }),
    );
  });

  it('delivers telemetry recent through the single shared bus', async () => {
    const { bridge, posted } = makeBridge();
    const response = await request(bridge, posted, 'r7', 'telemetry.recent', { limit: 5 });
    expect(response['ok']).toBe(true);
    const result = response['result'] as { records: LogRecord[] };
    expect(result.records).toHaveLength(1);
    expect(result.records[0].message).toBe('inference.completed');
  });
});

describe('extension workspace params', () => {
  const params: ExtensionModuleParams = {
    moduleType: 'extension',
    instanceId: 'nai.test.module@1',
    extensionId: 'nai.test.module',
    extensionName: 'Test Module',
    extensionVersion: '1.0.0',
    config: { window: '5m' },
  };

  it('accepts persisted extension params and generates the next instance id', () => {
    expect(isExtensionModuleParams(params)).toBe(true);
    expect(nextExtensionInstanceId('nai.test.module', ['nai.test.module@1'])).toBe('nai.test.module@2');
    expect(nextExtensionInstanceId('nai.test.module', [])).toBe('nai.test.module@1');
  });

  it('validates a persisted layout containing an extension panel', () => {
    const layout = {
      grid: { root: { type: 'branch', data: [] } },
      panels: {
        'nai.test.module@1': { contentComponent: 'module', params },
      },
    };
    expect(validateLayout(layout)).toBeNull();
    expect(isExtensionModuleParams({ ...params, extensionId: 'Bad Id' })).toBe(false);
    expect(
      isExtensionModuleParams({
        ...params,
        previousVersion: '0.9.0',
        versionConfigs: { '0.9.0': { window: '5m' } },
      }),
    ).toBe(true);
    expect(
      isExtensionModuleParams({
        ...params,
        versionConfigs: { '0.9.0': ['not-an-object'] },
      }),
    ).toBe(false);
  });

  it('decodes a workspace with an extension panel intact', () => {
    const layout = {
      grid: { root: { type: 'branch', data: [] } },
      panels: {
        'nai.test.module@1': { contentComponent: 'module', params },
      },
    };
    const encoded = JSON.stringify({
      version: WORKSPACE_VERSION,
      savedAt: '2026-11-25T18:00:00.000Z',
      layout,
    });
    const decoded = decodeWorkspace(encoded);
    expect(decoded.reason).toBe('ok');
    expect(decoded.layout).not.toBeNull();
  });
});
