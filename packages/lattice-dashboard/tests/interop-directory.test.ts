import { describe, expect, it, vi } from 'vitest';
import {
  FinosDirectoryClient,
  normalizeDirectoryPayload,
  remoteAppInitials,
} from '../src/interop/directory';
import {
  hostPreviewAvailable,
  INTEROP_DIRECTORY_PATH,
  INTEROP_POLICY_SCHEMA,
  INTEROP_PREVIEW_PATH,
  normalizeInteropPolicy,
} from '../src/interop/fdc3-web/policy';
import { validateRemoteAppUrl } from '../src/interop/remote-url';
import { remoteAppDescriptorFromContext } from '../src/workspace/schema';

const FIXED = new Date('2026-11-26T00:00:00.000Z');
const DASHBOARD = 'https://lattice.local';

const payload = {
  applications: [
    {
      appId: 'trading-view-chart',
      title: 'TradingView Chart',
      description: 'Chart demo',
      version: '1.0.0',
      publisher: 'Connectifi',
      type: 'web',
      details: { url: 'https://apps.connectifi-interop.com/sail/tradingviewChart.html' },
      interop: {
        intents: {
          listensFor: {
            ViewChart: { displayName: 'View Chart', contexts: ['fdc3.instrument'] },
          },
        },
        contexts: [{ type: 'fdc3.instrument' }],
      },
      hostManifests: { sail: { injectApi: '2.0' } },
    },
    {
      appId: 'fdc3-workbench',
      title: 'FDC3 Workbench',
      description: 'FDC3 toolbox',
      version: '1.0.0',
      publisher: 'FINOS',
      type: 'web',
      fdc3Version: '3.0',
      details: { url: 'https://fdc3.finos.org/toolbox/fdc3-workbench/' },
      interop: {
        intents: {
          listensFor: {
            ViewInstrument: {
              displayName: 'View Instrument',
              contexts: ['fdc3.instrument'],
            },
          },
        },
      },
      hostManifests: { sail: { injectApi: 1.2 } },
    },
    {
      appId: 'native-only',
      title: 'Native Only',
      description: 'Not a web app',
      version: '1.0.0',
      publisher: 'Test',
      type: 'native',
      details: { url: 'https://example.com/native' },
    },
    {
      appId: 'insecure-app',
      title: 'Insecure App',
      description: 'HTTP only',
      version: '1.0.0',
      publisher: 'Test',
      type: 'web',
      details: { url: 'http://example.com/app' },
    },
    {
      appId: 'credential-app',
      title: 'Credential App',
      description: 'Embedded creds',
      version: '1.0.0',
      publisher: 'Test',
      type: 'web',
      details: { url: 'https://user:pass@example.com/app' },
    },
    {
      appId: 'trading-view-chart',
      title: 'Duplicate',
      description: 'Duplicate id',
      version: '1.0.0',
      publisher: 'Test',
      type: 'web',
      details: { url: 'https://duplicate.example.com/app' },
    },
  ],
};

describe('FINOS app directory normalisation', () => {
  it('normalises record identities, intents, Sail declarations and availability', () => {
    const { apps, warnings } = normalizeDirectoryPayload(payload, {
      dashboardOrigin: DASHBOARD,
    });
    expect(apps.map((app) => app.appId)).toEqual([
      'trading-view-chart',
      'fdc3-workbench',
      'native-only',
      'insecure-app',
      'credential-app',
    ]);
    const trading = apps[0];
    expect(trading).toMatchObject({
      kind: 'remote',
      appId: 'trading-view-chart',
      title: 'TradingView Chart',
      publisher: 'Connectifi',
      origin: 'https://apps.connectifi-interop.com',
      sailInjectApi: '2.0',
      compatibility: 'sail-injected',
      fdc3Version: null,
      available: true,
    });
    expect(trading?.intents).toEqual([
      { intent: 'ViewChart', displayName: 'View Chart', contexts: ['fdc3.instrument'] },
    ]);

    const workbench = apps[1];
    expect(workbench?.sailInjectApi).toBe('1.2');
    expect(workbench?.fdc3Version).toBe('3.0');
    expect(workbench?.note).toContain('getAgent');
    expect(workbench?.available).toBe(true);

    expect(apps[2]?.available).toBe(false);
    expect(apps[2]?.unavailableReason).toContain('not launched as a web app');
    expect(apps[3]?.available).toBe(false);
    expect(apps[3]?.unavailableReason).toContain('https');
    expect(apps[4]?.available).toBe(false);
    expect(apps[4]?.unavailableReason).toContain('credentials');
    expect(warnings.some((warning) => warning.includes('rejected'))).toBe(true);
  });

  it('rejects non-FDC3 payloads', () => {
    expect(() => normalizeDirectoryPayload({ nope: true })).toThrow(
      /not an FDC3 application list/,
    );
  });

  it('generates non-network initials', () => {
    expect(remoteAppInitials('TradingView Chart')).toBe('TC');
    expect(remoteAppInitials('Workbench')).toBe('WO');
    expect(remoteAppInitials('')).toBe('?');
  });
});

describe('remote app URL policy', () => {
  it('allows only absolute HTTPS, non-private, non-dashboard origins without credentials', () => {
    expect(validateRemoteAppUrl('https://example.com/app', { dashboardOrigin: DASHBOARD }).ok).toBe(true);
    expect(validateRemoteAppUrl('http://example.com/app').ok).toBe(false);
    expect(validateRemoteAppUrl('javascript:alert(1)').ok).toBe(false);
    expect(validateRemoteAppUrl('file:///C:/app/index.html').ok).toBe(false);
    expect(validateRemoteAppUrl('https://user:pass@example.com/app').ok).toBe(false);
    expect(validateRemoteAppUrl('https://localhost/app').ok).toBe(false);
    expect(validateRemoteAppUrl('https://127.0.0.1/app').ok).toBe(false);
    expect(validateRemoteAppUrl('https://[::1]/app').ok).toBe(false);
    expect(validateRemoteAppUrl('https://10.0.0.1/app').ok).toBe(false);
    expect(validateRemoteAppUrl('https://192.168.1.1/app').ok).toBe(false);
    expect(
      validateRemoteAppUrl('https://lattice.local/app', { dashboardOrigin: DASHBOARD }).ok,
    ).toBe(false);
    expect(validateRemoteAppUrl('https://example.com/app', { dashboardOrigin: DASHBOARD }).ok).toBe(
      true,
    );
  });
});

describe('remote app descriptor from an interop context', () => {
  const context = {
    appId: 'trading-view-chart',
    title: 'TradingView Chart',
    url: 'https://apps.connectifi-interop.com/sail/tradingviewChart.html',
    origin: 'https://apps.connectifi-interop.com',
  };

  it('carries the host preview path into the persisted descriptor', () => {
    const descriptor = remoteAppDescriptorFromContext({
      ...context,
      previewPath: INTEROP_PREVIEW_PATH,
    });
    expect(descriptor).not.toBeNull();
    expect(descriptor?.previewPath).toBe(INTEROP_PREVIEW_PATH);
  });

  it('rejects a foreign preview path instead of persisting it', () => {
    expect(
      remoteAppDescriptorFromContext({
        ...context,
        previewPath: 'https://evil.example/preview',
      }),
    ).toBeNull();
  });
});

describe('host interop policy preview route', () => {
  const base = {
    schema: INTEROP_POLICY_SCHEMA,
    provider: 'NAI Lattice',
    providerVersion: 'test',
    fdc3Version: '3.0.0',
    directoryUrl: INTEROP_DIRECTORY_PATH,
    approvedOrigins: ['https://fdc3.finos.org'],
    remoteApplicationsEnabled: true,
    frameOrigins: ['https://fdc3.finos.org'],
  };

  it('accepts the host sandboxed preview document', () => {
    const policy = normalizeInteropPolicy({ ...base, previewUrl: INTEROP_PREVIEW_PATH });
    expect(policy).not.toBeNull();
    expect(policy?.previewUrl).toBe(INTEROP_PREVIEW_PATH);
    expect(policy !== null && hostPreviewAvailable(policy)).toBe(true);
  });

  it('stays compatible with a host that predates the preview route', () => {
    const policy = normalizeInteropPolicy(base);
    expect(policy).not.toBeNull();
    expect(policy?.previewUrl).toBeNull();
    expect(policy !== null && hostPreviewAvailable(policy)).toBe(false);
  });

  it('rejects a malformed or foreign preview route instead of downgrading silently', () => {
    expect(
      normalizeInteropPolicy({ ...base, previewUrl: 'https://evil.example/preview' }),
    ).toBeNull();
    expect(
      normalizeInteropPolicy({ ...base, previewUrl: '/lattice/api/interop/preview?x=1' }),
    ).toBeNull();
  });

  it('accepts an explicit host-level remote application disable policy', () => {
    const policy = normalizeInteropPolicy({
      ...base,
      previewUrl: null,
      approvedOrigins: [],
      frameOrigins: [],
      remoteApplicationsEnabled: false,
    });
    expect(policy).not.toBeNull();
    expect(policy?.remoteApplicationsEnabled).toBe(false);
    expect(policy !== null && hostPreviewAvailable(policy)).toBe(false);
  });

  it('rejects a contradictory disabled policy that still lists origins', () => {
    expect(
      normalizeInteropPolicy({
        ...base,
        previewUrl: null,
        remoteApplicationsEnabled: false,
      }),
    ).toBeNull();
  });
});

describe('FinosDirectoryClient cache and provenance', () => {
  function response(body: unknown): Response {
    return {
      ok: true,
      status: 200,
      json: async () => body,
    } as unknown as Response;
  }

  it('loads live, then serves the cached snapshot within the TTL', async () => {
    const fetchImpl = vi.fn(async () => response(payload));
    const client = new FinosDirectoryClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => FIXED,
      cacheTtlMs: 600_000,
      dashboardOrigin: DASHBOARD,
    });
    const live = await client.load();
    expect(live.source).toBe('live');
    expect(live.total).toBe(5);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const cached = await client.load();
    expect(cached.source).toBe('cached');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('returns the last snapshot as cached when a forced refresh fails', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(response(payload))
      .mockRejectedValueOnce(new Error('directory offline'));
    const client = new FinosDirectoryClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => FIXED,
      cacheTtlMs: 600_000,
      dashboardOrigin: DASHBOARD,
    });
    await client.load();
    const fallback = await client.load(true);
    expect(fallback.source).toBe('cached');
    expect(fallback.warnings[0]).toContain('directory offline');
    expect(fallback.total).toBe(5);
  });

  it('throws when there is no snapshot to fall back to', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('no network');
    });
    const client = new FinosDirectoryClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => FIXED,
    });
    await expect(client.load()).rejects.toThrow('no network');
  });
});

