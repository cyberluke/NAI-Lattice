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
    expect(wrapper.text()).toContain('WORKSPACE COMPOSITION');
    expect(wrapper.findAll('.catalog-row').length).toBeGreaterThan(5);
    expect(wrapper.find('.catalog-row-actions .catalog-ctl--primary').exists()).toBe(true);
    expect(wrapper.find('.catalog-header-actions .catalog-ctl--ghost').text()).toBe('CLOSE');
  });

  it('exposes module identity art, family accents and real pointer drag', async () => {
    const wrapper = mountDrawer(true);
    const row = wrapper.find('.catalog-row');
    expect(row.find('.catalog-identity__mark').exists()).toBe(true);
    expect(row.find('.catalog-drag').exists()).toBe(true);
    expect(row.attributes('style')).toContain('--catalog-accent');
    expect(row.find('.catalog-family').exists()).toBe(true);

    await row.find('.catalog-row-main').trigger('pointerdown', { button: 0 });
    const emitted = wrapper.emitted('dragModule');
    expect(emitted).toHaveLength(1);
    expect((emitted?.[0]?.[0] as { kind: string }).kind).toBe('builtin');
    expect(emitted?.[0]?.[1]).toBeInstanceOf(Event);
  });

  it('keeps OPEN as the click fallback', async () => {
    const wrapper = mountDrawer(true);
    const open = wrapper.findAll('button').find((candidate) => candidate.text() === 'OPEN');
    await open?.trigger('click');
    expect(wrapper.emitted('openModule')).toHaveLength(1);
  });

  it('does not advertise the legacy LUSI AIOps builtin when the package is absent', async () => {
    const wrapper = mountDrawer(true);
    const search = wrapper.find('input[type="search"]');
    await search.setValue('lusi');
    expect(wrapper.text()).not.toContain('LUSI AIOps');
    expect(wrapper.text()).toContain('No installed package matches the search.');
  });

  it('closes with Escape, leaving no drag surface behind', () => {
    const wrapper = mountDrawer(true);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(wrapper.emitted('close')).toHaveLength(1);
    expect(document.body.classList.contains('nai-dragging-module')).toBe(false);
    expect(document.querySelector('.nai-drag-ghost')).toBeNull();
  });
});
