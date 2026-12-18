import { enableAutoUnmount, mount } from '@vue/test-utils';
import { shallowRef, nextTick } from 'vue';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { APP_CONTEXT_KEY, type LatticeAppContext } from '../src/app-context';
import ShellChrome from '../src/shell/ShellChrome.vue';

function shellContext(): LatticeAppContext {
  return {
    summary: {
      summary: shallowRef({
        schema: 1,
        generatedAt: 1_764_000_000_000,
        window: 120,
        levels: { info: 118, warn: 1, error: 1 },
        errors: 2,
        components: { 'nai-os.observability': 118, 'nai-pilot': 2 },
        distinctTraceIds: 3,
        stream: {
          activeSseClients: 1,
          maxSseClients: 24,
          pushTotal: 40,
          subscribers: 1,
          brokerScansTotal: 40,
          lastScanUnixMs: 1_764_000_000_000,
          droppedTotal: 0,
        },
        health: {
          state: 'healthy',
          detail: null,
          lastError: null,
          sinceUnixMs: 1_764_000_000_000,
          uptimeMs: 90_000,
        },
        version: null,
        features: [],
        storage: null,
      }),
      error: shallowRef(null),
      stale: shallowRef(false),
      loading: shallowRef(false),
      lastFetchedAt: shallowRef(1_764_000_000_000),
      refresh: async () => undefined,
    },
    feed: {
      connection: shallowRef('live'),
      cursor: shallowRef(40),
      lastEventAt: shallowRef(1_764_000_000_000),
    },
    interop: {
      status: shallowRef('unavailable'),
      detail: shallowRef('No desktop agent'),
      agentName: shallowRef(null),
      channel: shallowRef(null),
      channelMode: shallowRef('none'),
    },
  } as unknown as LatticeAppContext;
}

function mountShell() {
  return mount(ShellChrome, {
    global: {
      provide: { [APP_CONTEXT_KEY]: shellContext() },
      // The workspace menu is teleported to <body>; render it in place so the
      // DOM contract is inspectable without touching the global document.
      stubs: { teleport: true },
    },
  });
}

type Wrapper = ReturnType<typeof mountShell>;

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function buttonByText(wrapper: Wrapper, label: string) {
  return wrapper.findAll('button').find((candidate) => normalize(candidate.text()) === label);
}

async function openWorkspaceMenu(wrapper: Wrapper): Promise<void> {
  const trigger = wrapper
    .findAll('button')
    .find((candidate) => normalize(candidate.text()).startsWith('WORKSPACE'));
  expect(trigger).toBeDefined();
  await trigger?.trigger('click');
  await nextTick();
}

enableAutoUnmount(afterEach);

beforeEach(() => {
  window.history.replaceState({}, '', '/lattice/');
});

afterEach(() => {
  window.history.replaceState({}, '', '/');
});

describe('ShellChrome workspace controls', () => {
  it('keeps all seven KPI cards (including storage) and promotes MODULES + LAYOUT to primary actions', async () => {
    const wrapper = mountShell();
    expect(wrapper.findAll('.kpi')).toHaveLength(7);
    expect(wrapper.findAll('.kpi').map((kpi) => kpi.find('.kpi-label').text())).toContain('Storage');
    expect(wrapper.findAll('.workspace-actions > button')).toHaveLength(2);
    expect(buttonByText(wrapper, 'MODULES')).toBeDefined();
    expect(buttonByText(wrapper, 'LAYOUT')).toBeDefined();

    await openWorkspaceMenu(wrapper);
    expect(buttonByText(wrapper, 'FLOAT ACTIVE')).toBeDefined();
    expect(buttonByText(wrapper, 'POP OUT ACTIVE')).toBeDefined();
    expect(buttonByText(wrapper, 'MAXIMIZE / RESTORE')).toBeDefined();
    expect(buttonByText(wrapper, 'DUPLICATE ACTIVE')).toBeDefined();
    expect(buttonByText(wrapper, 'RESET LAYOUT')).toBeDefined();
  });

  it('shows the canonical attention chip and opens the owning panel', async () => {
    const context = shellContext();
    context.summary.summary.value = {
      ...(context.summary.summary.value as NonNullable<typeof context.summary.summary.value>),
      attention: {
        schema: 1,
        level: 'critical',
        headline: 'Storage over budget',
        counts: { critical: 1, warning: 0, notice: 0 },
        findings: [
          {
            id: 'storage.pressure',
            severity: 'critical',
            source: 'storage',
            title: 'Storage over budget',
            detail: 'the volume is below its reserve',
            panel: 'storage',
            sinceUnixMs: 1,
            observedAtUnixMs: 2,
            evidence: null,
          },
        ],
      },
    };
    const requested: string[] = [];
    (context as unknown as { investigation: { requestPanel(panel: string): void } }).investigation =
      {
        requestPanel: (panel: string) => requested.push(panel),
      };

    const wrapper = mount(ShellChrome, {
      global: {
        provide: { [APP_CONTEXT_KEY]: context },
        stubs: { teleport: true },
      },
    });
    await nextTick();
    const chip = wrapper.find('.attention-chip');
    expect(chip.exists()).toBe(true);
    expect(normalize(chip.text())).toContain('Storage over budget');
    expect(chip.attributes('title')).toContain('below its reserve');
    await chip.trigger('click');
    expect(requested).toEqual(['storage']);
  });

  it('shows the measured host version with dashboard/protocol/storage details', async () => {
    const context = shellContext();
    context.summary.summary.value = {
      ...(context.summary.summary.value as NonNullable<typeof context.summary.summary.value>),
      version: {
        host: '0.1.17',
        dashboard: '0.1.0',
        protocolMin: 1,
        protocolMax: 1,
        storageSchema: 1,
      },
    };
    const wrapper = mount(ShellChrome, {
      global: {
        provide: { [APP_CONTEXT_KEY]: context },
        stubs: { teleport: true },
      },
    });
    await nextTick();
    const version = wrapper.find('.brand-version');
    expect(version.exists()).toBe(true);
    expect(version.text()).toBe('v0.1.17');
    expect(version.attributes('title')).toContain('Host 0.1.17');
    expect(version.attributes('title')).toContain('dashboard 0.1.0');
    expect(version.attributes('title')).toContain('protocol 1–1');
    expect(version.attributes('title')).toContain('storage schema 1');
  });

  it('falls back to the dashboard bundle version when the host is not measured', async () => {
    const wrapper = mountShell();
    await nextTick();
    const version = wrapper.find('.brand-version');
    expect(version.exists()).toBe(true);
    expect(version.text()).toBe('ui 0.1.0');
    expect(version.attributes('title')).toContain('host version not measured');
  });

  it('emits the appearance request from the jade LAYOUT action', async () => {
    const wrapper = mountShell();
    await buttonByText(wrapper, 'LAYOUT')?.trigger('click');
    expect(wrapper.emitted('appearance')).toEqual([[]]);
  });

  it('provides keyboard shortcuts for the two primary composition surfaces', () => {
    const wrapper = mountShell();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', altKey: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', altKey: true }));
    expect(wrapper.emitted('catalog')).toHaveLength(1);
    expect(wrapper.emitted('appearance')).toHaveLength(1);
    expect(buttonByText(wrapper, 'MODULES')?.attributes('aria-keyshortcuts')).toBe('Alt+M');
    expect(buttonByText(wrapper, 'LAYOUT')?.attributes('aria-keyshortcuts')).toBe('Alt+L');
  });

  it('requires a second, explicit confirmation before resetting the layout', async () => {
    const wrapper = mountShell();
    await openWorkspaceMenu(wrapper);
    const reset = buttonByText(wrapper, 'RESET LAYOUT');
    expect(reset?.attributes('aria-label')).toBe('Reset workspace layout');

    await reset?.trigger('click');
    expect(wrapper.emitted('action')).toBeUndefined();
    expect(wrapper.text()).toContain('Discard layout?');
    const confirm = buttonByText(wrapper, 'CONFIRM');
    const cancel = buttonByText(wrapper, 'CANCEL');
    expect(confirm?.attributes('aria-label')).toBe('Confirm reset workspace layout');
    expect(cancel?.attributes('aria-label')).toBe('Cancel workspace reset');
    expect(wrapper.find('[role="alert"]').text()).toContain('Discard layout?');

    await confirm?.trigger('click');
    expect(wrapper.emitted('action')).toEqual([['reset']]);
    expect(wrapper.text()).not.toContain('Discard layout?');
    expect(buttonByText(wrapper, 'RESET LAYOUT')).toBeDefined();
  });

  it('cancels a reset without emitting anything', async () => {
    const wrapper = mountShell();
    await openWorkspaceMenu(wrapper);
    await buttonByText(wrapper, 'RESET LAYOUT')?.trigger('click');
    await buttonByText(wrapper, 'CANCEL')?.trigger('click');

    expect(wrapper.emitted('action')).toBeUndefined();
    expect(wrapper.text()).not.toContain('Discard layout?');
    expect(buttonByText(wrapper, 'RESET LAYOUT')).toBeDefined();
  });

  it('keeps FLOAT/MAX/DUP one-step and clears a pending reset', async () => {
    const wrapper = mountShell();
    await openWorkspaceMenu(wrapper);
    await buttonByText(wrapper, 'RESET LAYOUT')?.trigger('click');
    await buttonByText(wrapper, 'FLOAT ACTIVE')?.trigger('click');

    expect(wrapper.text()).not.toContain('Discard layout?');
    expect(wrapper.emitted('action')).toEqual([['float']]);
  });

  it('hides POP in embed mode because NAI OS owns native windows', async () => {
    window.history.replaceState({}, '', '/lattice/?embed=1');
    const wrapper = mountShell();
    await openWorkspaceMenu(wrapper);

    expect(buttonByText(wrapper, 'POP OUT ACTIVE')).toBeUndefined();
    expect(wrapper.text()).not.toContain('POP OUT');
    expect(buttonByText(wrapper, 'RESET LAYOUT')).toBeDefined();
    expect(buttonByText(wrapper, 'FLOAT ACTIVE')).toBeDefined();
    expect(buttonByText(wrapper, 'MAXIMIZE / RESTORE')).toBeDefined();
    expect(buttonByText(wrapper, 'DUPLICATE ACTIVE')).toBeDefined();
  });
});
