import { describe, expect, it } from 'vitest';
import { parseCpu } from '../src/host/host-cpu';

const payload = {
  utilizationPct: 37.5,
  identity: {
    vendor: 'GenuineIntel',
    name: 'Intel(R) Core(TM) Ultra 9 285K',
    architecture: 'x86_64',
    family: 6,
    model: 198,
    stepping: 2,
    microcodeRevision: '0x121',
    baseFrequencyMhz: 3686,
    source: 'windows-registry+cpuid',
  },
  topology: {
    physicalCores: 24,
    logicalProcessors: 24,
    processorGroups: 1,
    numaNodes: 1,
    hybrid: true,
    baseFrequencyMhz: 3686,
    classes: [
      {
        id: 'p',
        label: 'Performance',
        efficiencyClass: 1,
        physicalCores: 8,
        logicalProcessors: [0, 1, 10, 11, 12, 13, 22, 23],
        coreIndices: [0, 1, 10, 11, 12, 13, 22, 23],
        utilizationPct: 92,
        utilityPct: 143,
        frequencyMhz: 5300,
      },
      {
        id: 'e',
        label: 'Efficiency',
        efficiencyClass: 0,
        physicalCores: 16,
        logicalProcessors: [2, 3, 4],
        coreIndices: [2, 3, 4],
        utilizationPct: 24,
        utilityPct: 51,
        frequencyMhz: 4500,
      },
    ],
    cores: [
      {
        index: 0,
        group: 0,
        efficiencyClass: 1,
        class: 'p',
        classLabel: 'Performance',
        logicalProcessor: 0,
        logicalProcessors: [0],
        utilizationPct: 92,
        utilityPct: 143,
        frequencyMhz: 5313,
        maxFrequencyPct: 100,
        parked: false,
        performanceLimitFlags: 0,
      },
    ],
    caches: [{ level: 3, type: 'unified', sizeBytes: 36 * 1024 ** 2, logicalProcessors: [0, 1] }],
    source: 'windows:GetLogicalProcessorInformationEx+pdh',
  },
  isa: {
    summary: { avx2: true, avxVnni: true, avx512: false },
    entries: [
      {
        id: 'avx2',
        label: 'AVX2',
        hardware: true,
        osEnabled: true,
        runtimeSelected: null,
        runtimeExecuted: null,
      },
    ],
    runtime: { state: 'unavailable', source: 'nai.matrix.telemetry.v1', reason: 'no producer' },
    source: 'cpuid+xgetbv',
    notes: ['capability is not execution'],
  },
  counters: {
    state: 'partial',
    source: 'pdh:Processor Information',
    sampledAt: 1,
    sampleDurationMs: 12.5,
    measurements: {
      processorTime: { state: 'measured', source: 'pdh', reason: null },
    },
    scheduler: { contextSwitchesPerSec: 1200, processorQueueLength: 0 },
    pmu: { state: 'unavailable', source: 'windows-pdh-pmc-probe', reason: 'no IPC counter' },
  },
  processes: { state: 'unavailable', source: 'etw-scheduler', reason: 'opt-in' },
  matrix: {
    state: 'unavailable',
    contract: 'nai.matrix.telemetry.v1',
    source: 'producer-file',
    reason: 'no producer',
    buckets: [],
    totals: null,
  },
  opportunities: {
    state: 'measured',
    items: [
      {
        id: 'scheduling.parked-p-cores',
        title: 'P-core capacity parked',
        classification: 'suspected',
        kind: 'scheduling',
        evidence: '2 parked',
        impact: 'latency',
        source: 'pdh',
      },
    ],
    reason: null,
    source: 'pdh',
    sampledAt: 1,
  },
  availability: {
    pmu: { state: 'unavailable', source: 'windows-pdh-pmc-probe', reason: 'no IPC counter' },
  },
};

describe('parseCpu', () => {
  it('parses the additive CPU observability contract', () => {
    const cpu = parseCpu(payload);
    expect(cpu).not.toBeNull();
    expect(cpu?.identity?.model).toBe(198);
    expect(cpu?.topology?.physicalCores).toBe(24);
    expect(cpu?.topology?.classes.map((entry) => [entry.id, entry.physicalCores])).toEqual([
      ['p', 8],
      ['e', 16],
    ]);
    expect(cpu?.topology?.cores[0]?.utilityPct).toBe(143);
    expect(cpu?.isa?.summary.avxVnni).toBe(true);
    expect(cpu?.counters?.pmu.state).toBe('unavailable');
    expect(cpu?.matrix?.contract).toBe('nai.matrix.telemetry.v1');
    expect(cpu?.opportunities?.items[0]?.classification).toBe('suspected');
  });

  it('keeps the historical utilization-only host payload working', () => {
    const cpu = parseCpu({ utilizationPct: 12.5 });
    expect(cpu?.utilizationPct).toBe(12.5);
    expect(cpu?.identity).toBeNull();
    expect(cpu?.topology).toBeNull();
    expect(cpu?.isa).toBeNull();
    expect(cpu?.matrix).toBeNull();
  });

  it('does not turn malformed nested values into measurements', () => {
    const cpu = parseCpu({
      utilizationPct: 9,
      topology: { physicalCores: '24', cores: 'nope', classes: null },
      isa: { entries: [{ id: 'avx2', hardware: 'yes' }] },
      counters: { state: 'banana', measurements: { processorTime: { state: 'measured' } } },
    });
    expect(cpu?.topology?.physicalCores).toBeNull();
    expect(cpu?.topology?.cores).toEqual([]);
    expect(cpu?.isa?.entries[0]?.hardware).toBeNull();
    expect(cpu?.counters?.state).toBe('unknown');
  });
});
