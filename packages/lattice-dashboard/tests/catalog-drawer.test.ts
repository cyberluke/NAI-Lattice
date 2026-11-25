import { mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';
import { APP_CONTEXT_KEY, type LatticeAppContext } from '../src/app-context';
import CatalogDrawer from '../src/extensions/CatalogDrawer.vue';
import { ExtensionCatalog } from '../src/extensions/catalog';

function context(): LatticeAppContext {
  const fetchImpl = vi.fn(async () => ({
    ok: true,
    json: async () => ({ schema: 'nai.extensions.catalog.v1', state: 'missing', modules: [] }),
  }));
  return {
    extensions: new ExtensionCatalog({ fetchImpl: fetchImpl as unknown as typeof fetch }),
  } as unknown as LatticeAppContext;
}

function mountDrawer(open: boolean) {
  return mount(CatalogDrawer, {
    props: { open },
    global: {
      provide: { [APP_CONTEXT_KEY as symbol]: context() },
    },
  });
}

describe('module catalog drawer', () => {
  it('does not render when closed', () => {
    const wrapper = mountDrawer(false);
    expect(wrapper.find('.catalog-overlay').exists()).toBe(false);
  });

  it('renders the real catalog when opened', () => {
    const wrapper = mountDrawer(true);
    expect(wrapper.find('.catalog-overlay').exists()).toBe(true);
    expect(wrapper.text()).toContain('MODULE CATALOG');
    expect(wrapper.findAll('.catalog-row').length).toBeGreaterThan(5);
  });
});
