import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import NaiTickerText from '../src/ticker/NaiTickerText.vue';
import TickerSettings from '../src/ticker/TickerSettings.vue';
import { normalizeTickerConfig } from '../src/ticker/config';
import { tickerEngine } from '../src/ticker/engine';

const LONG_PATH = 'C:\\Users\\lukes.COREI9\\AppData\\Local\\NAI\\Lattice\\runtime\\0.1.4';

function expectPathLabel(text: string): void {
  expect(text).not.toBe(LONG_PATH);
  expect(text.length).toBeLessThan(LONG_PATH.length);
  expect(text).toContain('…');
  expect(text.endsWith('0.1.4')).toBe(true);
}

function resetTicker(): void {
  tickerEngine.setGlobalPaused(false);
  tickerEngine.setConfig(normalizeTickerConfig(null));
}

afterEach(() => {
  resetTicker();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('NaiTickerText', () => {
  it('renders the full value, title and no action chrome when text fits', () => {
    resetTicker();
    const wrapper = mount(NaiTickerText, {
      props: { value: 'nai-os.observability', kind: 'component' },
    });
    expect(wrapper.text()).toBe('nai-os.observability');
    expect(wrapper.attributes('title')).toBe('nai-os.observability');
    expect(wrapper.attributes('tabindex')).toBeUndefined();
    expect(wrapper.find('button').exists()).toBe(false);
    expect(wrapper.attributes('data-ticker-overflow')).toBe('false');
  });

  it('shows a recognizable root and tail in static fallback but keeps the exact value exposed', () => {
    tickerEngine.setConfig({ enabled: false });
    const wrapper = mount(NaiTickerText, {
      props: { value: LONG_PATH, kind: 'path', copy: true },
    });
    expectPathLabel(wrapper.find('.nai-ticker__content').text());
    expect(wrapper.attributes('title')).toBe(LONG_PATH);
    expect(wrapper.attributes('data-ticker-static')).toBe('true');
    expect(wrapper.attributes('tabindex')).toBe('0');
  });

  it('exposes the shortened path label for the reading pause without replacing the value', () => {
    resetTicker();
    const wrapper = mount(NaiTickerText, {
      props: { value: LONG_PATH, kind: 'path', copy: true },
    });
    const short = wrapper.find('.nai-ticker__short');
    expect(short.exists()).toBe(true);
    expectPathLabel(short.text());
    expect(short.attributes('aria-hidden')).toBe('true');
    expect(wrapper.attributes('title')).toBe(LONG_PATH);
  });

  it('copies the complete original value, never the shortened display', async () => {
    tickerEngine.setConfig({ enabled: false });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const wrapper = mount(NaiTickerText, {
      props: { value: LONG_PATH, kind: 'path', copy: true },
    });
    expectPathLabel(wrapper.find('.nai-ticker__content').text());

    await wrapper.find('button').trigger('click');
    await flushPromises();
    expect(writeText).toHaveBeenCalledWith(LONG_PATH);
    expect(wrapper.find('button').text()).toBe('COPIED');
  });

  it('calls an authorized opener with the full value and keeps copy and open separate', async () => {
    resetTicker();
    const open = vi.fn();
    const wrapper = mount(NaiTickerText, {
      props: { value: LONG_PATH, kind: 'path', open },
    });
    const buttons = wrapper.findAll('button');
    expect(buttons).toHaveLength(1);
    await buttons[0].trigger('click');
    expect(open).toHaveBeenCalledWith(LONG_PATH);
  });

  it('uses the placeholder without offering actions when there is no value', () => {
    resetTicker();
    const wrapper = mount(NaiTickerText, {
      props: { value: null, kind: 'path', copy: true, placeholder: '—' },
    });
    expect(wrapper.text()).toBe('—');
    expect(wrapper.find('button').exists()).toBe(false);
    expect(wrapper.attributes('tabindex')).toBeUndefined();
  });
});

describe('TickerSettings', () => {
  it('toggles the global pause control and reflects runtime state', async () => {
    resetTicker();
    const wrapper = mount(TickerSettings);
    const pause = wrapper.findAll('button').find((button) => button.text() === 'PAUSE ALL');
    expect(pause).toBeDefined();
    await pause?.trigger('click');
    expect(tickerEngine.isGlobalPaused()).toBe(true);
    const resume = wrapper.findAll('button').find((button) => button.text() === 'RESUME ALL');
    expect(resume).toBeDefined();
    await resume?.trigger('click');
    expect(tickerEngine.isGlobalPaused()).toBe(false);
    wrapper.unmount();
  });

  it('normalizes and persists numeric settings through the engine', async () => {
    resetTicker();
    const wrapper = mount(TickerSettings);
    const velocity = wrapper.find('input[type="number"]');
    await velocity.setValue('999');
    await velocity.trigger('change');
    expect(tickerEngine.getConfig().velocityPxPerSecond).toBe(120);
    expect((velocity.element as HTMLInputElement).value).toBe('120');
    wrapper.unmount();
  });

  it('toggles an eligible category without touching other categories', async () => {
    resetTicker();
    const wrapper = mount(TickerSettings);
    const labels = wrapper.findAll('label');
    const traceLabel = labels.find((label) => label.text().includes('Trace IDs'));
    expect(traceLabel).toBeDefined();
    const checkbox = traceLabel?.find('input[type="checkbox"]');
    await checkbox?.setValue(false);
    await checkbox?.trigger('change');
    expect(tickerEngine.getConfig().categories.trace).toBe(false);
    expect(tickerEngine.getConfig().categories.span).toBe(true);
    wrapper.unmount();
  });
});
