import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent } from 'vue';
import {
  HostMetricsStore,
  buildResourceBarChartOption,
  buildResourceTimelineChartOption,
  parseHostMetrics,
} from '../src/host/host-metrics';
import { setHostPowerMode } from '../src/host/power-hint';
import ResourcesPanel from '../src/modules/resources/ResourcesPanel.vue';

vi.mock('../src/ui/LazyChart.vue', () => ({
  default: defineComponent({
    name: 'LazyChart',
    props: {
      option: { type: Object, required: true },
      ariaLabel: { type: String, default: '' },
    },
    template:
      '<div class="mock-chart" :data-label="ariaLabel" :data-series-type="option.series?.[0]?.type">{{ JSON.stringify(option.yAxis?.data ?? option.series?.map(s => s.name)) }}</div>',
  }),
}));

const RESOURCE_PAYLOAD = {
  schema: 1,
  generatedAt: 1_764_000_000_000,
  source: 'nvidia-smi+windows',
  cpu: { utilizationPct: 84.5 },
  memory: { totalBytes: 68_719_476_736, availableBytes: 25_769_803_776 },
  gpu: {
    name: 'NVIDIA GeForce RTX 4090',
    utilizationPct: 18,
    memoryUsedBytes: 5_368_709_120,
    memoryTotalBytes: 25_769_803_776,
    temperatureC: 47,
  },
  power: {
    onBattery: true,
    batterySaver: false,
    hasBattery: true,
    charging: false,
    batteryPct: 68,
    mode: 'battery',
    sampledAt: 1_764_000_000_000,
  },
  resources: {
    state: 'measured',
    reason: null,
    sampledAt: 1_764_000_000_000,
    sampleDurationMs: 1.4,
    headline: 'Heavy CPU load (85%) — led by Compiler (cicc.exe) (52.0%)',
    plainEnglish:
      'Processor usage is 85%, driven mainly by Compiler (cicc.exe) (52.0% across 16 processes). Memory is at 63% (40.0 GB of 64.0 GB used), with Microsoft Edge using 18.2 GB across 42 processes. Running on battery (68%) — NAI Lattice uses eco power throttling and slower polling.',
    highlights: [
      'Processor usage is 85%, driven mainly by Compiler (cicc.exe) (52.0% across 16 processes).',
    ],
    totalProcessCount: 248,
    totalAttributedCpuPct: 79.3,
    topProcesses: [
      {
        exe: 'cicc.exe',
        label: 'Compiler (cicc.exe)',
        category: 'Compiler / Build',
        processCount: 16,
        cpuPct: 52.0,
        memoryBytes: 3_221_225_472,
        memoryPct: 4.7,
        pids: [101, 102],
      },
      {
        exe: 'msedge.exe',
        label: 'Microsoft Edge',
        category: 'Browser',
        processCount: 42,
        cpuPct: 3.1,
        memoryBytes: 19_542_100_000,
        memoryPct: 28.4,
        pids: [201, 202],
      },
      {
        exe: 'node.exe',
        label: 'Node.js',
        category: 'Runtime / Dev Server',
        processCount: 2,
        cpuPct: 9.4,
        memoryBytes: 1_420_000_000,
        memoryPct: 2.1,
        pids: [301, 302],
      },
    ],
  },
};

describe('Workstation Resources module & battery-aware polling', () => {
  beforeEach(() => {
    setHostPowerMode('ac');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    setHostPowerMode('ac');
  });

  it('parses power status and plain-English resource diagnostics', () => {
    const parsed = parseHostMetrics(RESOURCE_PAYLOAD);
    expect(parsed.power?.mode).toBe('battery');
    expect(parsed.power?.batteryPct).toBe(68);
    expect(parsed.resources?.headline).toContain('Heavy CPU load (85%)');
    expect(parsed.resources?.topProcesses).toHaveLength(3);
  });

  it('builds bar graph options sorted by CPU % and Memory (GB)', () => {
    const parsed = parseHostMetrics(RESOURCE_PAYLOAD);
    const consumers = parsed.resources!.topProcesses;

    const cpuBar = buildResourceBarChartOption(consumers, 'cpu') as {
      yAxis: { data: string[] };
      series: Array<{ type: string; data: number[] }>;
    };
    expect(cpuBar.series[0].type).toBe('bar');
    // Reversed for horizontal bar chart so highest consumer renders on top (last item).
    expect(cpuBar.yAxis.data[cpuBar.yAxis.data.length - 1]).toContain('Compiler (cicc.exe)');
    expect(cpuBar.series[0].data[cpuBar.series[0].data.length - 1]).toBe(52.0);

    const memBar = buildResourceBarChartOption(consumers, 'memory') as {
      yAxis: { data: string[] };
      series: Array<{ type: string; data: number[] }>;
    };
    expect(memBar.yAxis.data[memBar.yAxis.data.length - 1]).toContain('Microsoft Edge');
  });

  it('builds timeline line chart across CPU %, Memory %, and GPU %', () => {
    const timeline = buildResourceTimelineChartOption([
      {
        at: 1_764_000_000_000,
        source: 'nvidia-smi+windows',
        cpuPct: 84.5,
        memoryPct: 62.5,
        gpuPct: 18,
        gpuMemoryPct: 20.8,
        gpuTemperatureC: 47,
      },
    ]) as { series: Array<{ name: string; type: string }> };
    expect(timeline.series.map((s) => s.name)).toEqual(['CPU %', 'Memory %', 'GPU %']);
  });

  it('adapts HostMetricsStore polling interval on battery and battery saver', async () => {
    vi.useFakeTimers();
    let mode: 'ac' | 'battery' | 'battery-saver' = 'battery';
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          ...RESOURCE_PAYLOAD,
          power: { ...RESOURCE_PAYLOAD.power, mode, onBattery: mode !== 'ac', batterySaver: mode === 'battery-saver' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    const store = new HostMetricsStore({
      fetchImpl: fetchMock as unknown as typeof fetch,
      intervalMs: 3000,
    });
    store.start();
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // On battery, 3000ms is NOT enough — waits 10,000ms.
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5000);
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Switch to battery-saver -> 15,000ms interval.
    mode = 'battery-saver';
    await store.refresh();
    await vi.advanceTimersByTimeAsync(11_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(4_000);
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(4);

    store.dispose();
  });

  it('renders plain-English narrative, bar chart, timeline chart, and process table in ResourcesPanel', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        return new Response(JSON.stringify(RESOURCE_PAYLOAD), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );
    const wrapper = mount(ResourcesPanel);
    await flushPromises();

    expect(wrapper.text()).toContain('Heavy CPU load (85%)');
    expect(wrapper.text()).toContain('Running on battery (68%)');
    expect(wrapper.text()).toContain('On battery (68%)');
    expect(wrapper.text()).toContain('10s eco');

    const charts = wrapper.findAll('.mock-chart');
    expect(charts).toHaveLength(2);
    expect(charts[0].attributes('data-series-type')).toBe('bar');
    expect(charts[1].attributes('data-series-type')).toBe('line');

    // Toggle bar graph metric to Memory (GB)
    const memBtn = wrapper.findAll('button.seg-btn').find((b) => b.text().includes('Memory'));
    expect(memBtn).toBeDefined();
    await memBtn!.trigger('click');
    expect(wrapper.findAll('.mock-chart')[0].attributes('data-label')).toContain('memory');

    expect(wrapper.find('.proc-table').text()).toContain('Microsoft Edge');
    wrapper.unmount();
  });
});
