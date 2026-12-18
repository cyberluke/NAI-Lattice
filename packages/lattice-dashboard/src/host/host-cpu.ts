/**
 * CPU observability contract for `GET /lattice/api/host-metrics`.
 *
 * New fields are additive. Older hosts return only `utilizationPct`; every
 * richer section parses to `null` and the UI degrades to the historical CPU
 * card instead of inventing zeros.
 */
export type HostCpuAvailabilityState = 'measured' | 'partial' | 'unavailable' | 'unknown';

export interface HostCpuAvailability {
  state: HostCpuAvailabilityState;
  source: string | null;
  reason: string | null;
}

export interface HostCpuIdentity {
  vendor: string | null;
  name: string | null;
  architecture: string | null;
  family: number | null;
  model: number | null;
  stepping: number | null;
  microcodeRevision: string | null;
  baseFrequencyMhz: number | null;
  source: string | null;
}

export interface HostCpuClass {
  id: string;
  label: string;
  efficiencyClass: number | null;
  physicalCores: number | null;
  logicalProcessors: number[];
  coreIndices: number[];
  utilizationPct: number | null;
  utilityPct: number | null;
  frequencyMhz: number | null;
}

export interface HostCpuCore {
  index: number;
  group: number | null;
  efficiencyClass: number | null;
  class: string | null;
  classLabel: string | null;
  logicalProcessor: number | null;
  logicalProcessors: number[];
  utilizationPct: number | null;
  utilityPct: number | null;
  frequencyMhz: number | null;
  maxFrequencyPct: number | null;
  parked: boolean | null;
  performanceLimitFlags: number | null;
}

export interface HostCpuCache {
  level: number | null;
  type: string | null;
  sizeBytes: number | null;
  logicalProcessors: number[];
}

export interface HostCpuTopology {
  physicalCores: number | null;
  logicalProcessors: number | null;
  processorGroups: number | null;
  numaNodes: number | null;
  hybrid: boolean | null;
  baseFrequencyMhz: number | null;
  classes: HostCpuClass[];
  cores: HostCpuCore[];
  caches: HostCpuCache[];
  source: string | null;
}

export interface HostIsaEntry {
  id: string;
  label: string;
  hardware: boolean | null;
  osEnabled: boolean | null;
  runtimeSelected: string | null;
  runtimeExecuted: number | null;
}

export interface HostCpuIsa {
  summary: {
    avx2: boolean | null;
    avxVnni: boolean | null;
    avx512: boolean | null;
  };
  entries: HostIsaEntry[];
  runtime: HostCpuAvailability;
  source: string | null;
  notes: string[];
}

export interface HostCpuCounters {
  state: HostCpuAvailabilityState;
  source: string | null;
  sampledAt: number | null;
  sampleDurationMs: number | null;
  measurements: Record<string, HostCpuAvailability>;
  scheduler: {
    contextSwitchesPerSec: number | null;
    processorQueueLength: number | null;
  };
  pmu: HostCpuAvailability;
}

export interface HostCpuMatrixBucket {
  key: string;
  runtime: string | null;
  build: string | null;
  backend: string | null;
  device: string | null;
  model: string | null;
  operator: string | null;
  m: number | null;
  n: number | null;
  k: number | null;
  batch: number | null;
  sequence: number | null;
  quantization: string | null;
  activation: string | null;
  layout: string | null;
  kernel: string | null;
  isa: string | null;
  phase: string | null;
  invocations: number | null;
  durationMs: number | null;
  fallbackReason: string | null;
  packingMs: number | null;
  estimatedFlops: number | null;
  estimatedBytes: number | null;
  sharePct: number | null;
}

export interface HostCpuMatrix {
  state: HostCpuAvailabilityState;
  contract: string | null;
  source: string | null;
  reason: string | null;
  sampledAt: number | null;
  sampleDurationMs: number | null;
  producedAt: number | null;
  invalidLines: number | null;
  truncated: boolean | null;
  buckets: HostCpuMatrixBucket[];
  totals: {
    invocations: number | null;
    durationMs: number | null;
    generatedAt: number | null;
  } | null;
}

export interface HostCpuOpportunity {
  id: string;
  title: string;
  classification: 'observed' | 'suspected' | 'confirmed' | 'unknown';
  kind: string | null;
  evidence: string | null;
  impact: string | null;
  source: string | null;
  sharePct: number | null;
}

export interface HostCpuOpportunities {
  state: HostCpuAvailabilityState;
  items: HostCpuOpportunity[];
  reason: string | null;
  source: string | null;
  sampledAt: number | null;
}

export interface HostCpuProcesses {
  state: HostCpuAvailabilityState;
  source: string | null;
  reason: string | null;
}

export interface HostCpuMetrics {
  utilizationPct: number | null;
  identity: HostCpuIdentity | null;
  topology: HostCpuTopology | null;
  isa: HostCpuIsa | null;
  counters: HostCpuCounters | null;
  processes: HostCpuProcesses | null;
  matrix: HostCpuMatrix | null;
  opportunities: HostCpuOpportunities | null;
  availability: Record<string, HostCpuAvailability>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nonNegativeOrNull(value: unknown): number | null {
  const number = numberOrNull(value);
  return number !== null && number >= 0 ? number : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function boolOrNull(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function stateOrUnknown(value: unknown): HostCpuAvailabilityState {
  return value === 'measured' || value === 'partial' || value === 'unavailable'
    ? value
    : 'unknown';
}

function parseAvailability(value: unknown): HostCpuAvailability {
  if (!isRecord(value)) {
    return { state: 'unknown', source: null, reason: null };
  }
  return {
    state: stateOrUnknown(value['state']),
    source: stringOrNull(value['source']),
    reason: stringOrNull(value['reason']),
  };
}

function parseAvailabilityMap(value: unknown): Record<string, HostCpuAvailability> {
  if (!isRecord(value)) return {};
  const out: Record<string, HostCpuAvailability> = {};
  for (const [key, entry] of Object.entries(value)) {
    out[key] = parseAvailability(entry);
  }
  return out;
}

function numberArray(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => (typeof entry === 'number' && Number.isFinite(entry) ? entry : null))
    .filter((entry): entry is number => entry !== null);
}

function parseIdentity(value: unknown): HostCpuIdentity | null {
  if (!isRecord(value)) return null;
  return {
    vendor: stringOrNull(value['vendor']),
    name: stringOrNull(value['name']),
    architecture: stringOrNull(value['architecture']),
    family: numberOrNull(value['family']),
    model: numberOrNull(value['model']),
    stepping: numberOrNull(value['stepping']),
    microcodeRevision: stringOrNull(value['microcodeRevision']),
    baseFrequencyMhz: nonNegativeOrNull(value['baseFrequencyMhz']),
    source: stringOrNull(value['source']),
  };
}

function parseClass(value: unknown): HostCpuClass | null {
  if (!isRecord(value) || typeof value['id'] !== 'string') return null;
  return {
    id: value['id'],
    label: stringOrNull(value['label']) ?? value['id'],
    efficiencyClass: numberOrNull(value['efficiencyClass']),
    physicalCores: nonNegativeOrNull(value['physicalCores']),
    logicalProcessors: numberArray(value['logicalProcessors']),
    coreIndices: numberArray(value['coreIndices']),
    utilizationPct: nonNegativeOrNull(value['utilizationPct']),
    utilityPct: numberOrNull(value['utilityPct']),
    frequencyMhz: numberOrNull(value['frequencyMhz']),
  };
}

function parseCore(value: unknown): HostCpuCore | null {
  if (!isRecord(value) || typeof value['index'] !== 'number') return null;
  return {
    index: value['index'],
    group: numberOrNull(value['group']),
    efficiencyClass: numberOrNull(value['efficiencyClass']),
    class: stringOrNull(value['class']),
    classLabel: stringOrNull(value['classLabel']),
    logicalProcessor: numberOrNull(value['logicalProcessor']),
    logicalProcessors: numberArray(value['logicalProcessors']),
    utilizationPct: nonNegativeOrNull(value['utilizationPct']),
    utilityPct: numberOrNull(value['utilityPct']),
    frequencyMhz: numberOrNull(value['frequencyMhz']),
    maxFrequencyPct: numberOrNull(value['maxFrequencyPct']),
    parked: boolOrNull(value['parked']),
    performanceLimitFlags: numberOrNull(value['performanceLimitFlags']),
  };
}

function parseCache(value: unknown): HostCpuCache | null {
  if (!isRecord(value)) return null;
  return {
    level: numberOrNull(value['level']),
    type: stringOrNull(value['type']),
    sizeBytes: nonNegativeOrNull(value['sizeBytes']),
    logicalProcessors: numberArray(value['logicalProcessors']),
  };
}

function parseTopology(value: unknown): HostCpuTopology | null {
  if (!isRecord(value)) return null;
  return {
    physicalCores: nonNegativeOrNull(value['physicalCores']),
    logicalProcessors: nonNegativeOrNull(value['logicalProcessors']),
    processorGroups: nonNegativeOrNull(value['processorGroups']),
    numaNodes: nonNegativeOrNull(value['numaNodes']),
    hybrid: boolOrNull(value['hybrid']),
    baseFrequencyMhz: nonNegativeOrNull(value['baseFrequencyMhz']),
    classes: Array.isArray(value['classes'])
      ? value['classes'].map(parseClass).filter((entry): entry is HostCpuClass => entry !== null)
      : [],
    cores: Array.isArray(value['cores'])
      ? value['cores'].map(parseCore).filter((entry): entry is HostCpuCore => entry !== null)
      : [],
    caches: Array.isArray(value['caches'])
      ? value['caches'].map(parseCache).filter((entry): entry is HostCpuCache => entry !== null)
      : [],
    source: stringOrNull(value['source']),
  };
}

function parseIsa(value: unknown): HostCpuIsa | null {
  if (!isRecord(value)) return null;
  const summary = isRecord(value['summary']) ? value['summary'] : {};
  return {
    summary: {
      avx2: boolOrNull(summary['avx2']),
      avxVnni: boolOrNull(summary['avxVnni']),
      avx512: boolOrNull(summary['avx512']),
    },
    entries: Array.isArray(value['entries'])
      ? value['entries']
          .map((entry): HostIsaEntry | null => {
            if (!isRecord(entry) || typeof entry['id'] !== 'string') return null;
            return {
              id: entry['id'],
              label: stringOrNull(entry['label']) ?? entry['id'],
              hardware: boolOrNull(entry['hardware']),
              osEnabled: boolOrNull(entry['osEnabled']),
              runtimeSelected: stringOrNull(entry['runtimeSelected']),
              runtimeExecuted: numberOrNull(entry['runtimeExecuted']),
            };
          })
          .filter((entry): entry is HostIsaEntry => entry !== null)
      : [],
    runtime: parseAvailability(value['runtime']),
    source: stringOrNull(value['source']),
    notes: Array.isArray(value['notes'])
      ? value['notes'].filter((entry): entry is string => typeof entry === 'string')
      : [],
  };
}

function parseCounters(value: unknown): HostCpuCounters | null {
  if (!isRecord(value)) return null;
  const scheduler = isRecord(value['scheduler']) ? value['scheduler'] : {};
  return {
    state: stateOrUnknown(value['state']),
    source: stringOrNull(value['source']),
    sampledAt: nonNegativeOrNull(value['sampledAt']),
    sampleDurationMs: nonNegativeOrNull(value['sampleDurationMs']),
    measurements: parseAvailabilityMap(value['measurements']),
    scheduler: {
      contextSwitchesPerSec: numberOrNull(scheduler['contextSwitchesPerSec']),
      processorQueueLength: numberOrNull(scheduler['processorQueueLength']),
    },
    pmu: parseAvailability(value['pmu']),
  };
}

function parseMatrix(value: unknown): HostCpuMatrix | null {
  if (!isRecord(value)) return null;
  const totals = isRecord(value['totals']) ? value['totals'] : null;
  return {
    state: stateOrUnknown(value['state']),
    contract: stringOrNull(value['contract']),
    source: stringOrNull(value['source']),
    reason: stringOrNull(value['reason']),
    sampledAt: nonNegativeOrNull(value['sampledAt']),
    sampleDurationMs: nonNegativeOrNull(value['sampleDurationMs']),
    producedAt: nonNegativeOrNull(value['producedAt']),
    invalidLines: nonNegativeOrNull(value['invalidLines']),
    truncated: boolOrNull(value['truncated']),
    buckets: Array.isArray(value['buckets'])
      ? value['buckets'].map(parseBucket).filter((entry): entry is HostCpuMatrixBucket => entry !== null)
      : [],
    totals:
      totals === null
        ? null
        : {
            invocations: nonNegativeOrNull(totals['invocations']),
            durationMs: nonNegativeOrNull(totals['durationMs']),
            generatedAt: nonNegativeOrNull(totals['generatedAt']),
          },
  };
}

function parseBucket(value: unknown): HostCpuMatrixBucket | null {
  if (!isRecord(value)) return null;
  const key = stringOrNull(value['key']);
  if (key === null) return null;
  return {
    key,
    runtime: stringOrNull(value['runtime']),
    build: stringOrNull(value['build']),
    backend: stringOrNull(value['backend']),
    device: stringOrNull(value['device']),
    model: stringOrNull(value['model']),
    operator: stringOrNull(value['operator']),
    m: numberOrNull(value['m']),
    n: numberOrNull(value['n']),
    k: numberOrNull(value['k']),
    batch: numberOrNull(value['batch']),
    sequence: numberOrNull(value['sequence']),
    quantization: stringOrNull(value['quantization']),
    activation: stringOrNull(value['activation']),
    layout: stringOrNull(value['layout']),
    kernel: stringOrNull(value['kernel']),
    isa: stringOrNull(value['isa']),
    phase: stringOrNull(value['phase']),
    invocations: nonNegativeOrNull(value['invocations']),
    durationMs: nonNegativeOrNull(value['durationMs']),
    fallbackReason: stringOrNull(value['fallbackReason']),
    packingMs: nonNegativeOrNull(value['packingMs']),
    estimatedFlops: nonNegativeOrNull(value['estimatedFlops']),
    estimatedBytes: nonNegativeOrNull(value['estimatedBytes']),
    sharePct: nonNegativeOrNull(value['sharePct']),
  };
}

function parseOpportunities(value: unknown): HostCpuOpportunities | null {
  if (!isRecord(value)) return null;
  return {
    state: stateOrUnknown(value['state']),
    items: Array.isArray(value['items'])
      ? value['items']
          .map((entry): HostCpuOpportunity | null => {
            if (!isRecord(entry) || typeof entry['id'] !== 'string') return null;
            const classification = entry['classification'];
            return {
              id: entry['id'],
              title: stringOrNull(entry['title']) ?? entry['id'],
              classification:
                classification === 'observed' ||
                classification === 'suspected' ||
                classification === 'confirmed'
                  ? classification
                  : 'unknown',
              kind: stringOrNull(entry['kind']),
              evidence: stringOrNull(entry['evidence']),
              impact: stringOrNull(entry['impact']),
              source: stringOrNull(entry['source']),
              sharePct: nonNegativeOrNull(entry['sharePct']),
            };
          })
          .filter((entry): entry is HostCpuOpportunity => entry !== null)
      : [],
    reason: stringOrNull(value['reason']),
    source: stringOrNull(value['source']),
    sampledAt: nonNegativeOrNull(value['sampledAt']),
  };
}

function parseProcesses(value: unknown): HostCpuProcesses | null {
  if (!isRecord(value)) return null;
  return {
    state: stateOrUnknown(value['state']),
    source: stringOrNull(value['source']),
    reason: stringOrNull(value['reason']),
  };
}

export function parseCpu(value: unknown): HostCpuMetrics | null {
  if (!isRecord(value)) return null;
  return {
    utilizationPct: nonNegativeOrNull(value['utilizationPct']),
    identity: parseIdentity(value['identity']),
    topology: parseTopology(value['topology']),
    isa: parseIsa(value['isa']),
    counters: parseCounters(value['counters']),
    processes: parseProcesses(value['processes']),
    matrix: parseMatrix(value['matrix']),
    opportunities: parseOpportunities(value['opportunities']),
    availability: parseAvailabilityMap(value['availability']),
  };
}
