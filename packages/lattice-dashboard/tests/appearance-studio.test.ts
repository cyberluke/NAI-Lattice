import { mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_CONTEXT_KEY, type LatticeAppContext } from '../src/app-context';
import AppearanceStudio from '../src/shell/AppearanceStudio.vue';
import { appearanceController } from '../src/theme/appearance';
import { LAYOUT_LIBRARY_KEY } from '../src/workspace/library';

function mountStudio(reset = vi.fn()) {
  const context = {
    workspacePersistence: {
      saveNow: vi.fn(),
      snapshot: () => ({
        grid: {
          root: { type: 'branch', data: [] },
          width: 1400,
          height: 800,
          orientation: 'HORIZONTAL',
        },
        panels: {
          'log-tail@1': {
            id: 'log-tail@1',
            contentComponent: 'module',
            title: 'Log Tail',
            params: { moduleType: 'log-tail', instanceId: 'log-tail@1' },
          },
        },
      }),
      reset,
    },
  } as unknown as LatticeAppContext;
  return mount(AppearanceStudio, {
    props: { open: true },
    global: { provide: { [APP_CONTEXT_KEY]: context } },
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

describe('Layout & Appearance studio', () => {
  it('applies layout controls to the live document', async () => {
    const wrapper = mountStudio();
    await wrapper.find('#studio-gap').setValue('9');
    expect(appearanceController.settings.value.geometry.gapPx).toBe(9);
    expect(document.documentElement.style.getPropertyValue('--nai-group-gap')).toBe('9px');

    await wrapper.find('#studio-tab-height').setValue('40');
    expect(document.documentElement.style.getPropertyValue('--nai-tab-height')).toBe('40px');
  });

  it('applies a preset and keeps the workspace layout untouched', async () => {
    const reset = vi.fn();
    const wrapper = mountStudio(reset);
    const card = wrapper.findAll('.preset-card').find((candidate) => candidate.text().includes('High contrast'));
    expect(card).toBeDefined();
    await card?.trigger('click');
    expect(appearanceController.settings.value.preset).toBe('saigon-high-contrast');
    expect(appearanceController.settings.value.tabs.outlineIntensity).toBeGreaterThan(0.8);

    const resetAppearance = wrapper
      .findAll('button')
      .find((candidate) => candidate.text() === 'RESET APPEARANCE');
    await resetAppearance?.trigger('click');
    expect(reset).not.toHaveBeenCalled();
    expect(appearanceController.settings.value.preset).toBe('saigon');
  });

  it('saves a named workspace layout without altering appearance', async () => {
    const wrapper = mountStudio();
    const before = JSON.stringify(appearanceController.settings.value);
    await wrapper.find('input[aria-label="Named workspace layout"]').setValue('Desk');
    const save = wrapper.findAll('button').find((candidate) => candidate.text() === 'SAVE CURRENT');
    await save?.trigger('click');
    expect(window.localStorage.getItem(LAYOUT_LIBRARY_KEY)).not.toBeNull();
    expect(JSON.stringify(appearanceController.settings.value)).toBe(before);
    expect(wrapper.text()).toContain('Desk');
  });

  it('closes with Escape from the keyboard', () => {
    const wrapper = mountStudio();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(wrapper.emitted('close')).toHaveLength(1);
  });

  it('applies tab branding controls without touching the workspace', async () => {
    const wrapper = mountStudio();
    await wrapper.find('#studio-graphical-titles').setValue(false);
    expect(appearanceController.settings.value.tabs.graphicalTitles).toBe(false);
    await wrapper.find('#studio-wordmark-scale').setValue('1.15');
    expect(appearanceController.settings.value.tabs.graphicalTitleScale).toBe(1.15);
    expect(document.documentElement.style.getPropertyValue('--nai-tab-artwork-scale')).toBe('1.15');
    await wrapper.find('#studio-wordmark-max-width').setValue('168');
    expect(appearanceController.settings.value.tabs.graphicalTitleMaxWidthPx).toBe(168);
    expect(document.documentElement.style.getPropertyValue('--nai-tab-artwork-max-width')).toBe('168px');
    await wrapper.find('#studio-wordmark-gap').setValue('9');
    expect(appearanceController.settings.value.tabs.graphicalTitleGapPx).toBe(9);
    expect(document.documentElement.style.getPropertyValue('--nai-tab-artwork-gap')).toBe('9px');
  });

  it('does not render closed', () => {
    const wrapper = mount(AppearanceStudio, {
      props: { open: false },
      global: { provide: { [APP_CONTEXT_KEY]: {} as LatticeAppContext } },
    });
    expect(wrapper.find('.studio-overlay').exists()).toBe(false);
  });
});
