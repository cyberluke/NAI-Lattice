import { mount } from '@vue/test-utils';
import { nextTick, shallowRef } from 'vue';
import type { DockviewPanelApi } from 'dockview-vue';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { APP_CONTEXT_KEY, type LatticeAppContext } from '../src/app-context';
import {
  compactTabLabel,
  isDarkBackground,
  resolveTabArtworkPath,
  tabArtworkGroupKey,
  tabArtworkLayout,
  verifiedTabArtwork,
  type BrandableModule,
} from '../src/extensions/branding';
import { firstPartyBrandOverride } from '../src/extensions/first-party-branding';
import { validateManifest, type ExtensionManifest } from '../src/extensions/manifest';
import type {
  ExtensionCatalog,
  ExtensionModuleDescriptor,
} from '../src/extensions/catalog';
import LatticeTab from '../src/shell/LatticeTab.vue';
import { appearanceController } from '../src/theme/appearance';

const HASH = 'a'.repeat(64);
const OTHER_HASH = 'b'.repeat(64);

function manifestFor(
  id: string,
  name: string,
  artwork: Record<string, string> | null,
): ExtensionManifest {
  const files: Record<string, string> = { 'index.html': HASH };
  if (artwork !== null) {
    for (const path of Object.values(artwork)) files[path] = HASH;
  }
  const raw: Record<string, unknown> = {
    schema: 'nai.module.v1',
    id,
    name,
    description: 'tab branding test module',
    version: '1.0.0',
    vendor: { id: 'nanotrik', name: 'NANOTRIK.AI' },
    product: id,
    minLatticeVersion: '0.1.0',
    entry: 'index.html',
    integrity: { algorithm: 'sha256', files },
    themeContract: 'nai.theme.v1',
    minSize: { width: 320, height: 240 },
    capabilities: ['telemetry.read'],
    fdc3: { contexts: { publishes: [], subscribes: [] }, intents: { raises: [], handles: [] } },
    dataSources: [],
    lifecycle: { activation: 'lazy' },
  };
  if (artwork !== null) raw['branding'] = { tabArtwork: artwork };
  const validated = validateManifest(raw);
  if (!validated.ok) throw new Error(validated.errors.join(', '));
  return validated.manifest;
}

function descriptor(
  id: string,
  name: string,
  artwork: Record<string, string> | null,
  verified = true,
  digest = HASH,
): ExtensionModuleDescriptor {
  const manifest = manifestFor(id, name, artwork);
  if (artwork !== null) {
    for (const path of Object.values(artwork)) manifest.integrity.files[path] = digest;
  }
  return {
    id,
    version: '1.0.0',
    name,
    manifest,
    integrity: { algorithm: 'sha256', verified, filesChecked: 1, filesDeclared: 1 },
    publisher: { verified, keyId: 'test-key', vendorId: 'nanotrik', error: null },
  } as unknown as ExtensionModuleDescriptor;
}

function fakeApi(title: string): DockviewPanelApi {
  return {
    title,
    isActive: false,
    onDidActiveChange: () => ({ dispose() {} }),
    onDidTitleChange: () => ({ dispose() {} }),
    close: () => {},
  } as unknown as DockviewPanelApi;
}

function extensionParams(id: string, name: string) {
  return {
    moduleType: 'extension',
    instanceId: `${id}@1`,
    extensionId: id,
    extensionName: name,
    extensionVersion: '1.0.0',
  };
}

function mountTab(
  modules: ExtensionModuleDescriptor[],
  id: string,
  name: string,
  title = name,
) {
  const catalog = {
    extensions: shallowRef(modules),
    findExtension: (extensionId: string, version: string) =>
      modules.find((module) => module.id === extensionId && module.version === version),
  } as unknown as ExtensionCatalog;
  return mount(LatticeTab, {
    props: {
      params: {
        api: fakeApi(title),
        params: extensionParams(id, name),
      },
    },
    global: {
      provide: {
        [APP_CONTEXT_KEY]: { extensions: catalog } as unknown as LatticeAppContext,
      },
    },
  });
}

beforeEach(() => {
  window.localStorage.clear();
  appearanceController.reset();
});

afterEach(() => {
  appearanceController.reset();
  window.localStorage.clear();
});

describe('tab artwork resolution', () => {
  const variants = {
    default: 'branding/tab.png',
    light: 'branding/tab-light.png',
    dark: 'branding/tab-dark.png',
  };

  it('selects the variant for the tab surface and falls back to default', () => {
    const dark = descriptor('nai.test.dark', 'Test Dark', variants);
    const single = descriptor('nai.test.single', 'Test Single', { default: 'branding/tab.png' });
    expect(verifiedTabArtwork(dark, true)?.path).toBe('branding/tab-dark.png');
    expect(verifiedTabArtwork(dark, false)?.path).toBe('branding/tab-light.png');
    expect(verifiedTabArtwork(single, true)?.path).toBe('branding/tab.png');
    expect(verifiedTabArtwork(single, false)?.path).toBe('branding/tab.png');
    expect(resolveTabArtworkPath(dark.manifest, false)).toBe('branding/tab-light.png');
    expect(isDarkBackground('#0d1117')).toBe(true);
    expect(isDarkBackground('#f5f5f5')).toBe(false);
  });

  it('refuses artwork when integrity or the publisher is not verified', () => {
    const artwork = { default: 'branding/tab.png' };
    expect(verifiedTabArtwork(descriptor('nai.test.a', 'Alpha', artwork, false), true)).toBeNull();
    const untrusted = descriptor('nai.test.b', 'Beta', artwork);
    untrusted.publisher = { ...untrusted.publisher, verified: false };
    expect(verifiedTabArtwork(untrusted as BrandableModule, true)).toBeNull();
    expect(verifiedTabArtwork(undefined, true)).toBeNull();
  });

  it('groups modules by the shipped artwork digest', () => {
    const first = descriptor('nai.signal.newswire', 'SIGNAL Newswire', {
      default: 'branding/tab.png',
    });
    const sibling = descriptor('nai.signal.research', 'SIGNAL Research', {
      default: 'branding/tab.png',
    });
    const other = descriptor('nai.signal.other', 'SIGNAL Other', {
      default: 'branding/tab.png',
    }, true, OTHER_HASH);
    expect(tabArtworkGroupKey(first.manifest)).toBe(tabArtworkGroupKey(sibling.manifest));
    expect(tabArtworkGroupKey(first.manifest)).not.toBe(tabArtworkGroupKey(other.manifest));
  });

  it('keeps a compact module identifier and duplicate suffix', () => {
    expect(
      compactTabLabel('SIGNAL Newswire', 'SIGNAL Newswire', [
        'SIGNAL Newswire',
        'SIGNAL Research',
      ]),
    ).toBe('Newswire');
    expect(
      compactTabLabel('SIGNAL Newswire · B', 'SIGNAL Newswire', [
        'SIGNAL Newswire',
        'SIGNAL Research',
      ]),
    ).toBe('Newswire · B');
    expect(compactTabLabel('LUSI Engine', 'LUSI Engine', ['LUSI Engine'])).toBeNull();
    expect(
      compactTabLabel('Alpha Grid', 'Alpha Grid', ['Alpha Grid', 'Beta Chart']),
    ).toBe('Alpha Grid');
  });

  it('renders a tall lockup as a full-width band and a 5:1 wordmark compact', () => {
    expect(tabArtworkLayout(479, 192)).toBe('band');
    expect(tabArtworkLayout(200, 100)).toBe('band');
    expect(tabArtworkLayout(640, 128)).toBe('mark');
    expect(tabArtworkLayout(900, 180)).toBe('mark');
    expect(tabArtworkLayout(100, 100)).toBe('mark');
    expect(tabArtworkLayout(150, 100)).toBe('mark');
    expect(tabArtworkLayout(0, 0)).toBe('mark');
    expect(tabArtworkLayout(Number.NaN, 192)).toBe('mark');
  });

  it('defines canonical first-party branding without touching signed packages', () => {
    const hive = firstPartyBrandOverride('nai.cyberlukes-beehive.runtime');
    expect(hive?.name).toBe("CyberLuke's BEEHIVE");
    expect(hive?.layout).toBe('full');
    expect(hive?.artworkUrl).toContain('hive-tab-artwork');
    const lusi = firstPartyBrandOverride('nai.lusi.engine');
    expect(lusi?.name).toBeUndefined();
    expect(lusi?.layout).toBe('full');
    expect(lusi?.artworkUrl).toContain('lusi-tab-artwork');
    expect(firstPartyBrandOverride('nai.signal.peer-mesh')).toBeUndefined();
  });
});

describe('LatticeTab wordmark', () => {
  const artwork = { default: 'branding/tab-artwork.png' };

  it('renders verified artwork, keeps the text title and shows the module label', async () => {
    const modules = [
      descriptor('nai.signal.newswire', 'SIGNAL Newswire', artwork),
      descriptor('nai.signal.research', 'SIGNAL Research', artwork),
    ];
    const wrapper = mountTab(modules, 'nai.signal.newswire', 'SIGNAL Newswire');
    await nextTick();
    const image = wrapper.find('.lattice-tab__art img');
    expect(image.exists()).toBe(true);
    expect(image.attributes('src')).toBe(
      '/lattice/extensions/nai.signal.newswire/1.0.0/branding/tab-artwork.png',
    );
    expect(image.attributes('draggable')).toBe('false');
    const title = wrapper.find('.lattice-tab__title');
    expect(title.text()).toBe('SIGNAL Newswire');
    expect(title.classes()).toContain('lattice-tab__title--visually-hidden');
    expect(wrapper.find('.lattice-tab__art-label').text()).toBe('Newswire');
    expect(wrapper.classes()).toContain('lattice-tab--artwork');
  });

  it('shows no compact label for a single-module product', async () => {
    const modules = [descriptor('nai.lusi.engine', 'LUSI Engine', artwork)];
    const wrapper = mountTab(modules, 'nai.lusi.engine', 'LUSI Engine');
    await nextTick();
    expect(wrapper.find('.lattice-tab__art img').exists()).toBe(true);
    expect(wrapper.find('.lattice-tab__art-label').exists()).toBe(false);
  });

  it('switches a tall LUSI lockup to the full-width band layout', async () => {
    const modules = [descriptor('nai.lusi.engine', 'LUSI Engine', artwork)];
    const wrapper = mountTab(modules, 'nai.lusi.engine', 'LUSI Engine');
    await nextTick();
    const image = wrapper.find('.lattice-tab__art img');
    Object.defineProperty(image.element, 'naturalWidth', { value: 479, configurable: true });
    Object.defineProperty(image.element, 'naturalHeight', { value: 192, configurable: true });
    await image.trigger('load');
    expect(wrapper.classes()).toContain('lattice-tab--artwork-band');
    expect(wrapper.attributes('data-artwork-layout')).toBe('band');
  });

  it('keeps a 5:1 wordmark on the compact layout', async () => {
    const modules = [descriptor('nai.signal.newswire', 'SIGNAL Newswire', artwork)];
    const wrapper = mountTab(modules, 'nai.signal.newswire', 'SIGNAL Newswire');
    await nextTick();
    const image = wrapper.find('.lattice-tab__art img');
    Object.defineProperty(image.element, 'naturalWidth', { value: 640, configurable: true });
    Object.defineProperty(image.element, 'naturalHeight', { value: 128, configurable: true });
    await image.trigger('load');
    expect(wrapper.classes()).not.toContain('lattice-tab--artwork-band');
    expect(wrapper.attributes('data-artwork-layout')).toBe('mark');
  });

  it('treats multiple installed versions of one module as one product module', async () => {
    const installed = descriptor('nai.lusi.engine', 'LUSI Engine', artwork);
    const newer = { ...installed, version: '1.0.1' } as typeof installed;
    const wrapper = mountTab(
      [installed, newer],
      'nai.lusi.engine',
      'LUSI Engine',
    );
    await nextTick();
    expect(wrapper.find('.lattice-tab__art img').exists()).toBe(true);
    expect(wrapper.find('.lattice-tab__art-label').exists()).toBe(false);
  });

  it('falls back to the text title when the appearance control disables wordmarks', async () => {
    const modules = [descriptor('nai.signal.newswire', 'SIGNAL Newswire', artwork)];
    const wrapper = mountTab(modules, 'nai.signal.newswire', 'SIGNAL Newswire');
    await nextTick();
    appearanceController.setTabs({ graphicalTitles: false });
    await nextTick();
    expect(wrapper.find('.lattice-tab__art img').exists()).toBe(false);
    expect(wrapper.find('.lattice-tab__title').classes()).not.toContain(
      'lattice-tab__title--visually-hidden',
    );
  });

  it('falls back when the image fails to load', async () => {
    const modules = [descriptor('nai.signal.newswire', 'SIGNAL Newswire', artwork)];
    const wrapper = mountTab(modules, 'nai.signal.newswire', 'SIGNAL Newswire');
    await nextTick();
    await wrapper.find('.lattice-tab__art img').trigger('error');
    await nextTick();
    expect(wrapper.find('.lattice-tab__art img').exists()).toBe(false);
    expect(wrapper.find('.lattice-tab__title').classes()).not.toContain(
      'lattice-tab__title--visually-hidden',
    );
  });

  it('does not render artwork for an unverified package or an unbranded module', async () => {
    const unverified = mountTab(
      [descriptor('nai.signal.newswire', 'SIGNAL Newswire', artwork, false)],
      'nai.signal.newswire',
      'SIGNAL Newswire',
    );
    await nextTick();
    expect(unverified.find('.lattice-tab__art img').exists()).toBe(false);

    const plain = mountTab(
      [descriptor('nai.plain.module', 'Plain Module', null)],
      'nai.plain.module',
      'Plain Module',
    );
    await nextTick();
    expect(plain.find('.lattice-tab__art img').exists()).toBe(false);
    expect(plain.find('.lattice-tab__title').text()).toBe('Plain Module');
  });

  it('switches light and dark artwork with the tab surface', async () => {
    const modules = [
      descriptor('nai.signal.newswire', 'SIGNAL Newswire', {
        default: 'branding/tab.png',
        light: 'branding/tab-light.png',
        dark: 'branding/tab-dark.png',
      }),
    ];
    const wrapper = mountTab(modules, 'nai.signal.newswire', 'SIGNAL Newswire');
    await nextTick();
    expect(wrapper.find('.lattice-tab__art img').attributes('src')).toContain('tab-dark.png');
    appearanceController.setSemanticColor('panelAlt', '#f5f5f5');
    await nextTick();
    expect(wrapper.find('.lattice-tab__art img').attributes('src')).toContain('tab-light.png');
  });
});

describe('LatticeTab attention badge', () => {
  function mountBuiltin(severity: 'critical' | 'warning' | 'notice' | null) {
    const findings =
      severity === null
        ? []
        : [
            {
              id: 'storage.pressure',
              severity,
              source: 'storage',
              title: 'Storage over budget',
              detail: 'the volume is below its reserve',
              panel: 'storage',
              sinceUnixMs: 1,
              observedAtUnixMs: 2,
              evidence: null,
            },
          ];
    return mount(LatticeTab, {
      props: {
        params: {
          api: fakeApi('Storage'),
          params: { moduleType: 'storage', instanceId: 'storage@test' },
        },
      },
      global: {
        provide: {
          [APP_CONTEXT_KEY]: {
            summary: { summary: shallowRef({ attention: { findings } }) },
          } as unknown as LatticeAppContext,
        },
      },
    });
  }

  it('marks the owning tab with the finding severity', async () => {
    const wrapper = mountBuiltin('critical');
    await nextTick();
    expect(wrapper.find('.lattice-tab__attention--critical').exists()).toBe(true);
    expect(wrapper.find('.lattice-tab__attention').attributes('aria-label')).toContain(
      'Storage over budget',
    );
  });

  it('leaves unrelated and clear tabs unmarked', async () => {
    const clean = mountBuiltin(null);
    await nextTick();
    expect(clean.find('.lattice-tab__attention').exists()).toBe(false);

    const other = mount(LatticeTab, {
      props: {
        params: {
          api: fakeApi('Health'),
          params: { moduleType: 'health', instanceId: 'health@test' },
        },
      },
      global: {
        provide: {
          [APP_CONTEXT_KEY]: {
            summary: {
              summary: shallowRef({
                attention: {
                  findings: [
                    {
                      id: 'storage.pressure',
                      severity: 'critical',
                      panel: 'storage',
                      title: 'Storage over budget',
                      detail: '',
                    },
                  ],
                },
              }),
            },
          } as unknown as LatticeAppContext,
        },
      },
    });
    await nextTick();
    expect(other.find('.lattice-tab__attention').exists()).toBe(false);
  });
});
