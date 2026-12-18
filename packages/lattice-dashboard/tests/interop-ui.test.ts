import { flushPromises, mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { describe, expect, it, vi } from 'vitest';
import { APP_CONTEXT_KEY, type LatticeAppContext } from '../src/app-context';
import type { Context, DirectoryApp } from '../src/extensions/contracts';
import { LATTICE_CONTEXTS } from '../src/extensions/contracts';
import { Fdc3Adapter } from '../src/interop/adapter';
import type { FinosDirectoryClient, FinosDirectorySnapshot } from '../src/interop/directory';
import {
  INTEROP_DIRECTORY_PATH,
  INTEROP_POLICY_SCHEMA,
  INTEROP_PREVIEW_PATH,
  type InteropHostPolicy,
  type InteropPolicyClient,
} from '../src/interop/fdc3-web/policy';
import { LatticeInteropHub } from '../src/interop/hub';
import InteropDirectory from '../src/modules/interop/InteropDirectory.vue';
import RemoteAppPanel from '../src/modules/interop/RemoteAppPanel.vue';
import type { RemoteAppDescriptor } from '../src/workspace/schema';

const REMOTE: RemoteAppDescriptor = {
  appId: 'trading-view-chart',
  title: 'TradingView Chart',
  url: 'https://apps.connectifi-interop.com/sail/tradingviewChart.html',
  origin: 'https://apps.connectifi-interop.com',
};

const REMOTE_HOST: DirectoryApp = {
  appId: 'nai.lattice.remote-app',
  name: 'Remote FDC3 App',
  title: 'Remote FDC3 App',
  version: '1.0.0',
  vendor: { id: 'test', name: 'Test' },
  kind: 'builtin',
  moduleType: 'remote-app',
  intents: [],
  contexts: { publishes: [LATTICE_CONTEXTS.remoteApp], subscribes: [] },
  capabilities: [],
  available: true,
};

const SNAPSHOT: FinosDirectorySnapshot = {
  apps: [
    {
      kind: 'remote',
      appId: 'trading-view-chart',
      title: 'TradingView Chart',
      description: 'Chart demo',
      version: '1.0.0',
      publisher: 'Connectifi',
      type: 'web',
      url: REMOTE.url,
      origin: REMOTE.origin,
      iconUrl: null,
      intents: [
        { intent: 'ViewChart', displayName: 'View Chart', contexts: ['fdc3.instrument'] },
      ],
      contexts: ['fdc3.instrument'],
      sailInjectApi: '2.0',
      compatibility: 'sail-injected',
      fdc3Version: null,
      available: true,
      unavailableReason: null,
      note: 'Declares Sail injectApi 2.0. The Connectifi host did not resolve DNS on 2026-11-26.',
    },
  ],
  fetchedAt: '2026-11-26T00:00:00.000Z',
  revalidatedAt: '2026-11-26T00:00:00.000Z',
  contentUpdatedAt: '2026-11-25T12:00:00.000Z',
  source: 'live',
  warnings: [],
  total: 1,
};

const POLICY: InteropHostPolicy = {
  schema: INTEROP_POLICY_SCHEMA,
  provider: 'NAI Lattice',
  providerVersion: 'test',
  fdc3Version: '3.0.0',
  directoryUrl: INTEROP_DIRECTORY_PATH,
  previewUrl: INTEROP_PREVIEW_PATH,
  approvedOrigins: ['https://fdc3.finos.org'],
  remoteApplicationsEnabled: true,
  frameOrigins: ['https://fdc3.finos.org'],
  available: true,
  reason: null,
};

function makeContext(
  directory: FinosDirectoryClient,
  policy: InteropHostPolicy = POLICY,
): LatticeAppContext {
  const interopHub = new LatticeInteropHub();
  const interop = new Fdc3Adapter({ agent: null });
  return {
    interop,
    interopHub,
    finosDirectory: directory,
    interopPolicy: {
      load: vi.fn(async () => policy),
      cachedPolicy: () => policy,
    } as unknown as InteropPolicyClient,
  } as unknown as LatticeAppContext;
}

function fakeDirectory(): FinosDirectoryClient {
  return {
    load: vi.fn(async () => SNAPSHOT),
    cachedSnapshot: () => SNAPSHOT,
  } as unknown as FinosDirectoryClient;
}

describe('Interop directory UI', () => {
  it('shows the live directory, the Sail injection warning and opens a sandboxed panel on confirmation', async () => {
    const context = makeContext(fakeDirectory());
    context.interopHub.setDirectoryProvider(() => [REMOTE_HOST]);
    const opened: Array<Context | null | undefined> = [];
    context.interopHub.registerOpener('nai.lattice.remote-app', (incoming) => {
      opened.push(incoming);
    });

    const wrapper = mount(InteropDirectory, {
      attachTo: document.body,
      global: {
        provide: { [APP_CONTEXT_KEY]: context },
        stubs: { teleport: true },
      },
    });
    await flushPromises();
    expect(wrapper.text()).toContain('TradingView Chart');
    expect(wrapper.text()).toContain('SAIL INJECT 2.0');
    expect(wrapper.text()).toContain('HOST POLICY');
    expect(wrapper.text()).toContain('no FDC3 messaging');
    expect(wrapper.text()).toContain('DISPLAY ONLY');

    const preview = wrapper
      .findAll('button')
      .find((button) => button.text().includes('PREVIEW'));
    expect(preview).toBeDefined();
    await preview?.trigger('click');
    await nextTick();
    expect(wrapper.text()).toContain('OPEN DISPLAY-ONLY');

    const confirm = wrapper
      .findAll('button')
      .find((button) => button.text().includes('OPEN DISPLAY-ONLY'));
    await confirm?.trigger('click');
    await flushPromises();

    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({
      type: LATTICE_CONTEXTS.remoteApp,
      appId: REMOTE.appId,
      url: REMOTE.url,
      origin: REMOTE.origin,
      previewPath: INTEROP_PREVIEW_PATH,
    });
    expect(wrapper.text()).toContain('opened TradingView Chart in the host sandbox preview');
    wrapper.unmount();
  });

  it('disables remote embedding when the host capability policy is disabled', async () => {
    const disabled: InteropHostPolicy = {
      ...POLICY,
      remoteApplicationsEnabled: false,
      previewUrl: null,
      approvedOrigins: [],
      frameOrigins: [],
    };
    const context = makeContext(fakeDirectory(), disabled);
    context.interopHub.setDirectoryProvider(() => [REMOTE_HOST]);
    const wrapper = mount(InteropDirectory, {
      global: {
        provide: { [APP_CONTEXT_KEY]: context },
        stubs: { teleport: true },
      },
    });
    await flushPromises();
    expect(wrapper.text()).toContain('REMOTE DISABLED');
    expect(wrapper.text()).toContain('REMOTE EMBEDDING DISABLED');
    const preview = wrapper.find('[data-fdc3-action="preview"]');
    expect(preview.attributes('disabled')).toBeDefined();
    const openFdc3 = wrapper.find('[data-fdc3-action="open-fdc3"]');
    expect(openFdc3.attributes('disabled')).toBeDefined();
    wrapper.unmount();
  });

  it('does not preview a record with no available web URL', async () => {
    const load = vi.fn(async () => SNAPSHOT);
    load.mockResolvedValueOnce({
      ...SNAPSHOT,
      apps: [
        {
          ...SNAPSHOT.apps[0]!,
          appId: 'insecure-app',
          title: 'Insecure App',
          url: 'http://example.com/app',
          origin: '',
          available: false,
          unavailableReason: 'remote app URL must use https',
        },
      ],
    });
    const directory = {
      load,
      cachedSnapshot: () => SNAPSHOT,
    } as unknown as FinosDirectoryClient;
    const wrapper = mount(InteropDirectory, {
      global: {
        provide: { [APP_CONTEXT_KEY]: makeContext(directory) },
        stubs: { teleport: true },
      },
    });
    await flushPromises();
    const preview = wrapper
      .findAll('button')
      .find((button) => button.text().includes('PREVIEW'));
    expect(preview?.attributes('disabled')).toBeDefined();
    expect(wrapper.text()).toContain('must use https');
    wrapper.unmount();
  });
});

describe('Remote app panel sandbox', () => {
  it('renders a cross-origin iframe with the declared sandbox and no agent bridge', () => {
    const wrapper = mount(RemoteAppPanel, {
      props: { remote: REMOTE },
      global: { provide: { [APP_CONTEXT_KEY]: makeContext(fakeDirectory()) } },
    });
    const iframe = wrapper.find('iframe');
    expect(iframe.exists()).toBe(true);
    expect(iframe.attributes('src')).toBe(REMOTE.url);
    expect(iframe.attributes('sandbox')).toBe('allow-scripts allow-same-origin allow-forms');
    expect(iframe.attributes('referrerpolicy')).toBe('no-referrer');
    expect(wrapper.text()).toContain('NO FDC3 INJECTION');
    expect(wrapper.text()).toContain('NO NATIVE ACCESS');
    wrapper.unmount();
  });

  it('uses the same-origin host preview document for an unapproved origin', () => {
    const preview = { ...REMOTE, previewPath: INTEROP_PREVIEW_PATH };
    const wrapper = mount(RemoteAppPanel, {
      props: { remote: preview },
      global: { provide: { [APP_CONTEXT_KEY]: makeContext(fakeDirectory()) } },
    });
    const iframe = wrapper.find('iframe');
    expect(iframe.exists()).toBe(true);
    const expected = new URL(INTEROP_PREVIEW_PATH, window.location.origin);
    expected.searchParams.set('appId', preview.appId);
    expect(iframe.attributes('src')).toBe(expected.toString());
    expect(iframe.attributes('data-remote-preview')).toBe('host');
    expect(wrapper.text()).toContain('HOST SANDBOX PREVIEW');
    expect(wrapper.text()).toContain('script-free preview document');
    wrapper.unmount();
  });

  it('refuses an invalid descriptor and renders no frame', () => {
    const wrapper = mount(RemoteAppPanel, {
      props: { remote: { ...REMOTE, url: 'http://example.com/app', origin: 'http://example.com' } },
      global: { provide: { [APP_CONTEXT_KEY]: makeContext(fakeDirectory()) } },
    });
    expect(wrapper.find('iframe').exists()).toBe(false);
    expect(wrapper.text()).toContain('REMOTE APP REFUSED');
    wrapper.unmount();
  });
});

