import { flushPromises, mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  APP_CONTEXT_KEY,
  TIME_CONTEXT_KEY,
  type LatticeAppContext,
} from '../src/app-context';
import GlobalToolbar from '../src/shell/GlobalToolbar.vue';
import { InvestigationStore } from '../src/state/investigation';
import { createTimeContextStore, type TimeContextStore } from '../src/time/context';

function mountToolbar(
  investigation: InvestigationStore,
  attach = false,
  time?: TimeContextStore,
) {
  return mount(GlobalToolbar, {
    attachTo: attach ? document.body : undefined,
    global: {
      provide: {
        [APP_CONTEXT_KEY]: { investigation } as unknown as LatticeAppContext,
        ...(time === undefined ? {} : { [TIME_CONTEXT_KEY]: time }),
      },
    },
  });
}

describe('global search toolbar', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('submits a supported query to the shared investigation store', async () => {
    const investigation = new InvestigationStore();
    investigation.setSince(1_700_000_000_000);
    const wrapper = mountToolbar(investigation);
    const input = wrapper.find('input[type="search"]');
    await input.setValue('component:"nai-os" AND level:ERROR');

    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(investigation.searchRequest.value).toMatchObject({
      text: '',
      component: 'nai-os',
      trace: '',
      level: 'error',
      sinceMs: 1_700_000_000_000,
    });
    expect(wrapper.text()).toContain('SEARCHING');
    expect(window.localStorage.getItem('nai.lattice.query.history.v1')).toContain('level:ERROR');

    const request = investigation.searchRequest.value!;
    investigation.setSearchStatus({
      state: 'done',
      count: 3,
      truncated: false,
      message: null,
      nonce: request.nonce,
    });
    await nextTick();
    expect(wrapper.text()).toContain('3 ROWS');
  });

  it('rejects an unsupported field visibly instead of sending it', async () => {
    const investigation = new InvestigationStore();
    const wrapper = mountToolbar(investigation);
    await wrapper.find('input[type="search"]').setValue('operation:"window.activate"');
    await wrapper.find('form').trigger('submit');
    expect(wrapper.text()).toContain('Unsupported field');
    expect(investigation.searchRequest.value).toBeNull();
  });

  it('sends the selected global time window with the search', async () => {
    const investigation = new InvestigationStore();
    const time = createTimeContextStore({ storage: null, now: () => 1_800_000_000_000 });
    const wrapper = mountToolbar(investigation, false, time);

    await wrapper.find('[data-time-preset="15m"]').trigger('click');
    expect(time.preset.value).toBe('15m');
    expect(wrapper.text()).toContain('WINDOW LAST 15M');

    await wrapper.find('input[type="search"]').setValue('level:WARN');
    await wrapper.find('form.global-query').trigger('submit');
    await flushPromises();

    expect(investigation.searchRequest.value).toMatchObject({
      level: 'warn',
      sinceMs: 1_800_000_000_000 - 15 * 60 * 1000,
      untilMs: 1_800_000_000_000,
    });
  });

  it('applies a valid custom absolute range', async () => {
    const investigation = new InvestigationStore();
    const time = createTimeContextStore({ storage: null, now: () => 1_800_000_000_000 });
    const wrapper = mountToolbar(investigation, false, time);

    await wrapper.find('[data-time-preset="custom"]').trigger('click');
    const inputs = wrapper.findAll('input[type="datetime-local"]');
    await inputs[0].setValue('2027-01-15T10:00:00');
    await inputs[1].setValue('2027-01-15T11:00:00');
    await wrapper.find('form.time-custom').trigger('submit');

    expect(time.preset.value).toBe('custom');
    expect(time.sinceMs.value).toBe(new Date('2027-01-15T10:00:00').getTime());
    expect(time.untilMs.value).toBe(new Date('2027-01-15T11:00:00').getTime());
    expect(wrapper.find('form.time-custom').exists()).toBe(false);
  });

  it('rejects an inverted custom range visibly', async () => {
    const investigation = new InvestigationStore();
    const time = createTimeContextStore({ storage: null, now: () => 1_800_000_000_000 });
    const wrapper = mountToolbar(investigation, false, time);

    await wrapper.find('[data-time-preset="custom"]').trigger('click');
    const inputs = wrapper.findAll('input[type="datetime-local"]');
    await inputs[0].setValue('2027-01-15T11:00:00');
    await inputs[1].setValue('2027-01-15T10:00:00');
    await wrapper.find('form.time-custom').trigger('submit');

    expect(wrapper.text()).toContain('End must follow start');
    expect(time.isLive.value).toBe(true);
    expect(wrapper.find('form.time-custom').exists()).toBe(true);
  });

  it('focuses the global input from the keyboard shortcut', async () => {
    const investigation = new InvestigationStore();
    const wrapper = mountToolbar(investigation, true);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true }));
    await nextTick();
    expect(document.activeElement).toBe(wrapper.find('input[type="search"]').element);
    wrapper.unmount();
  });
});
