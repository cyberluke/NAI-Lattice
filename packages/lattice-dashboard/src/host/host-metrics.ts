import { shallowRef, type ShallowRef } from 'vue';
import type { LatticeChartOption } from '../charts/echarts';
import { CHART_COLORS, CHART_TEXT_STYLE } from '../charts/palette';
import { isAbortError } from '../query/client';
import { formatClock } from '../ui/format';
import { parseCpu, type HostCpuMetrics } from './host-cpu';
import {
  adaptivePollDelayMs,
  setHostPowerMode,
  type HostPowerMode,
} from './power-hint';

export type { HostCpuMetrics } from './host-cpu';
export type {
  HostCpuAvailability,
  HostCpuClass,
  HostCpuCore,
  HostCpuCounters,
  HostCpuIsa,
  HostCpuMatrix,
  HostCpuOpportunity,
  HostCpuTopology,
} from './host-cpu';

/**
 * `GET /lattice/api/host-metrics` (frozen contract §8).
 *
 * Every number is a host measurement. An absent sampler is `null`, never a
 * synthesized zero: `gpu: null` means "no NVIDIA sampler on this host" and
 * `source: "none"` means the host measured no GPU at all.
 */

export interface HostMemoryMetrics {
  totalBytes: number | null;
  availableBytes: number | null;
}

export type HostAvailabilityState = 'measured' | 'partial' | 'unavailable' | 'unknown';

/** Per-metric provenance; a reason is mandatory whenever data is not measured. */
export interface HostMetricAvailability {
  state: HostAvailabilityState;
  source: string | null;
  reason: string | null;
}

export type HostAvailability = Record<string, HostMetricAvailability>;

export interface HostGpuMetrics {
  id: string | null;
  vendor: string | null;
  source: string | null;
  backend: string | null;
  name: string | null;
  utilizationPct: number | null;
  memoryUsedBytes: number | null;
  /** Legacy alias for hardware capacity, never the dynamic WDDM budget. */
  memoryTotalBytes: number | null;
  memoryCapacityBytes: number | null;
  memoryCapacitySource: string | null;
  memoryCapacityScope: string | null;
  memoryUsedScope: string | null;
  memoryBudgetBytes: number | null;
  memoryBudgetUsageBytes: number | null;
  memoryBudgetSegment: string | null;
  memoryBudgetSource: string | null;
  memoryBudgetScope: string | null;
  memoryBudgetProcessId: number | null;
  memoryBudgetProcessName: string | null;
  memoryKind: string | null;
  dedicatedMemoryUsedBytes: number | null;
  dedicatedMemoryTotalBytes: number | null;
  sharedMemoryUsedBytes: number | null;
  sharedMemoryTotalBytes: number | null;
  sharedMemoryBudgetBytes: number | null;
  temperatureC: number | null;
  driverVersion: string | null;
  status: string | null;
  pnpDeviceId: string | null;
  persistentId: string | null;
  identityMapping: string | null;
  identityMappingReason: string | null;
  architectureFamily: string | null;
  architectureCode: string | null;
  architectureSource: string | null;
  sampledAt: number | null;
  detail: string | null;
  availability: HostAvailability;
}

export interface HostNpuMetrics {
  id: string | null;
  vendor: string | null;
  name: string | null;
  source: string | null;
  backend: string | null;
  status: string | null;
  luid: string | null;
  pnpDeviceId: string | null;
  persistentId: string | null;
  identityMapping: string | null;
  identityMappingReason: string | null;
  utilizationPct: number | null;
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
  memoryCapacityBytes: number | null;
  memoryCapacitySource: string | null;
  memoryCapacityScope: string | null;
  memoryUsedScope: string | null;
  memoryBudgetBytes: number | null;
  memoryBudgetSegment: string | null;
  memoryBudgetSource: string | null;
  memoryBudgetScope: string | null;
  memoryBudgetProcessId: number | null;
  memoryBudgetProcessName: string | null;
  memoryKind: string | null;
  driverVersion: string | null;
  firmwareVersion: string | null;
  firmwareImages: string[];
  runtimeVersion: string | null;
  runtimePluginVersion: string | null;
  runtimeSource: string | null;
  /** Installed DriverStore compiler (deprecated alias for compatibility). */
  compilerVersion: string | null;
  compilerLoaderVersion: string | null;
  compilerSource: string | null;
  installedCompilerVersion: string | null;
  installedCompilerLoaderVersion: string | null;
  installedCompilerSource: string | null;
  loadedCompilerVersion: string | null;
  loadedCompilerLoaderVersion: string | null;
  loadedCompilerSource: string | null;
  modelCompilerProvenanceOwner: string | null;
  modelCompilerType: string | null;
  modelCompilerVersion: string | null;
  modelCompilerDriverVersion: string | null;
  modelCompilerSource: string | null;
  sampledAt: number | null;
  detail: string | null;
  availability: HostAvailability;
}

export interface HostLusiLane {
  available: boolean | null;
  provider: string | null;
  backend: string | null;
  model: string | null;
  device: string | null;
  status: string | null;
  runtimeStatus: string | null;
  detail: string | null;
  policy: string | null;
  policyAllowed: boolean | null;
  policyReason: string | null;
}

export interface LusiOrchestratorPhysicalDevice {
  id: string;
  name: string;
  class: string;
  vendor: string | null;
  vramUsedBytes: number | null;
  vramBudgetBytes: number | null;
  sharedRamBytes: number | null;
  utilizationPct: number | null;
  healthGeneration: number | null;
  status: string;
  quarantineReason?: string | null;
  activeWorkloads: number | null;
  activeModels: string[];
}

export interface LusiOrchestratorStep {
  index: number;
  device: string | null;
  deviceClass: string | null;
  backend: string | null;
  provider: string | null;
  status: string;
  reason: string | null;
}

export interface LusiOrchestratorPriorityLane {
  workload: string;
  label: string;
  qos: string | null;
  defaultPlacement?: string | null;
  requestedPlacement?: string | null;
  activeStep: number | null;
  activeModel: string | null;
  activeDevice: string | null;
  activeBackend: string | null;
  activeProvider: string | null;
  steps: LusiOrchestratorStep[];
}

export interface LusiOrchestratorModelLaneStep {
  slot: string;
  deviceClass: string;
  backend: string;
  state: string;
  highlighted: boolean;
}

export interface LusiOrchestratorLoadedModel {
  id: string;
  name: string;
  workload: string | null;
  residency: string;
  executionState?: string | null;
  executionMeasured?: boolean | null;
  requestedPlacement?: string | null;
  actualBackend?: string | null;
  actualPhysicalDevice?: string | null;
  artifact: string | null;
  runtime: string | null;
  provider: string | null;
  deviceId: string | null;
  deviceClass: string | null;
  memoryBytes: number | null;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  rtf: number | null;
  tokPerSec: number | null;
  migrationMode: string | null;
  laneSteps: LusiOrchestratorModelLaneStep[];
  details: Record<string, unknown>;
}

export interface LusiOrchestratorBrowserEndpoint {
  client: string;
  clientName?: string | null;
  adapterLuid: string | null;
  dxgiAdapterLuid?: string | null;
  adapterName: string | null;
  correlatedResourceId?: string | null;
  isLuidCorrelated?: boolean | null;
  backend?: string | null;
  modelId?: string | null;
  webgpuActive: boolean | null;
  [key: string]: unknown;
}

export interface LusiOrchestratorOverview {
  schema: string;
  version: string | null;
  authority: string | null;
  physicalDevices: LusiOrchestratorPhysicalDevice[];
  priorityLanes: LusiOrchestratorPriorityLane[];
  loadedModels: LusiOrchestratorLoadedModel[];
  browserEndpoints: LusiOrchestratorBrowserEndpoint[];
}

export interface HostLusiNpuModel {
  lane: string;
  available: boolean | null;
  model: string | null;
  device: string | null;
  backend: string | null;
  provider: string | null;
  detail: string | null;
}

/** A loopback API path declared by LUSI models.json or the host probe. */
export interface HostLusiApi {
  method: string;
  path: string;
  description: string | null;
  source: string | null;
}

/** The Ollama-compatible base URL LUSI reports, when present. */
export interface HostLusiOllamaCompat {
  available: boolean | null;
  baseUrl: string | null;
  model: string | null;
}

export interface HostLusiMetrics {
  state: string;
  protocol: string | null;
  product: string | null;
  version: string | null;
  port: number | null;
  apiVersion: string | null;
  instanceId: string | null;
  pid: number | null;
  contractHash: string | null;
  /** Loopback base URL the host probes; never a remote/credentialed URL. */
  baseUrl: string | null;
  /** Exact `GET /v1/models` probe URL, when a port is known. */
  modelsUrl: string | null;
  apis: HostLusiApi[];
  ollamaCompat: HostLusiOllamaCompat | null;
  startedAt: string | null;
  source: string | null;
  discoveryPath: string | null;
  sampledAt: number | null;
  reason: string | null;
  policyMode: string | null;
  policyVersion: string | null;
  capabilities: Record<string, HostLusiLane>;
  npuModels: HostLusiNpuModel[];
  readiness: Record<string, unknown> | null;
  laneErrors: Record<string, string> | null;
  orchestrator: LusiOrchestratorOverview | null;
  availability: HostAvailability;
}

export interface HostPowerStatus {
  onBattery: boolean;
  batterySaver: boolean;
  hasBattery: boolean;
  charging: boolean;
  batteryPct: number | null;
  mode: HostPowerMode;
  sampledAt: number | null;
}

export interface HostResourceConsumer {
  exe: string;
  label: string;
  category: string;
  processCount: number;
  cpuPct: number;
  memoryBytes: number;
  memoryPct: number | null;
  pids: number[];
}

export interface HostResourceSummary {
  state: 'measured' | 'unavailable';
  reason: string | null;
  sampledAt: number | null;
  sampleDurationMs: number | null;
  headline: string | null;
  plainEnglish: string | null;
  highlights: string[];
  totalProcessCount: number;
  totalAttributedCpuPct: number;
  topProcesses: HostResourceConsumer[];
}

export interface HostMetrics {
  schema: number;
  generatedAt: number | null;
  source: string;
  cpu: HostCpuMetrics | null;
  memory: HostMemoryMetrics | null;
  gpu: HostGpuMetrics | null;
  gpus: HostGpuMetrics[];
  npu: HostNpuMetrics | null;
  lusi: HostLusiMetrics | null;
  power: HostPowerStatus | null;
  resources: HostResourceSummary | null;
}

/** One chart/series point. Values stay nullable; a missing value is a gap. */
export interface HostSample {
  /** Host `generatedAt` when present; local receipt time only as a fallback. */
  at: number;
  source: string;
  cpuPct: number | null;
  memoryPct: number | null;
  gpuPct: number | null;
  gpuMemoryPct: number | null;
  gpuTemperatureC: number | null;
}

export const HOST_SAMPLE_LIMIT = 150;
export const HOST_METRICS_INTERVAL_MS = 3000;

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

function nonEmptyStringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parseMemory(value: unknown): HostMemoryMetrics | null {
  if (!isRecord(value)) return null;
  return {
    totalBytes: nonNegativeOrNull(value['totalBytes']),
    availableBytes: nonNegativeOrNull(value['availableBytes']),
  };
}

function parseAvailability(value: unknown): HostAvailability {
  if (!isRecord(value)) return {};
  const out: HostAvailability = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!isRecord(entry)) continue;
    const state = entry['state'];
    if (
      state !== 'measured' &&
      state !== 'partial' &&
      state !== 'unavailable' &&
      state !== 'unknown'
    ) {
      continue;
    }
    out[key] = {
      state,
      source: nonEmptyStringOrNull(entry['source']),
      reason: nonEmptyStringOrNull(entry['reason']),
    };
  }
  return out;
}

function parseStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is string => typeof entry === 'string' && entry.length > 0,
  );
}

function parseGpu(value: unknown): HostGpuMetrics | null {
  // Explicit null (or an absent field) is the honest "no sampler" state.
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) return null;
  return {
    id: nonEmptyStringOrNull(value['id']),
    vendor: nonEmptyStringOrNull(value['vendor']),
    source: nonEmptyStringOrNull(value['source']),
    backend: nonEmptyStringOrNull(value['backend']),
    name: nonEmptyStringOrNull(value['name']),
    utilizationPct: nonNegativeOrNull(value['utilizationPct']),
    memoryUsedBytes: nonNegativeOrNull(value['memoryUsedBytes']),
    memoryTotalBytes: nonNegativeOrNull(value['memoryTotalBytes']),
    memoryCapacityBytes: nonNegativeOrNull(value['memoryCapacityBytes']),
    memoryCapacitySource: nonEmptyStringOrNull(value['memoryCapacitySource']),
    memoryCapacityScope: nonEmptyStringOrNull(value['memoryCapacityScope']),
    memoryUsedScope: nonEmptyStringOrNull(value['memoryUsedScope']),
    memoryBudgetBytes: nonNegativeOrNull(value['memoryBudgetBytes']),
    memoryBudgetUsageBytes: nonNegativeOrNull(value['memoryBudgetUsageBytes']),
    memoryBudgetSegment: nonEmptyStringOrNull(value['memoryBudgetSegment']),
    memoryBudgetSource: nonEmptyStringOrNull(value['memoryBudgetSource']),
    memoryBudgetScope: nonEmptyStringOrNull(value['memoryBudgetScope']),
    memoryBudgetProcessId: nonNegativeOrNull(value['memoryBudgetProcessId']),
    memoryBudgetProcessName: nonEmptyStringOrNull(value['memoryBudgetProcessName']),
    memoryKind: nonEmptyStringOrNull(value['memoryKind']),
    dedicatedMemoryUsedBytes: nonNegativeOrNull(value['dedicatedMemoryUsedBytes']),
    dedicatedMemoryTotalBytes: nonNegativeOrNull(value['dedicatedMemoryTotalBytes']),
    sharedMemoryUsedBytes: nonNegativeOrNull(value['sharedMemoryUsedBytes']),
    sharedMemoryTotalBytes: nonNegativeOrNull(value['sharedMemoryTotalBytes']),
    sharedMemoryBudgetBytes: nonNegativeOrNull(value['sharedMemoryBudgetBytes']),
    temperatureC: numberOrNull(value['temperatureC']),
    driverVersion: nonEmptyStringOrNull(value['driverVersion']),
    status: nonEmptyStringOrNull(value['status']),
    pnpDeviceId: nonEmptyStringOrNull(value['pnpDeviceId']),
    persistentId: nonEmptyStringOrNull(value['persistentId']),
    identityMapping: nonEmptyStringOrNull(value['identityMapping']),
    identityMappingReason: nonEmptyStringOrNull(value['identityMappingReason']),
    architectureFamily: nonEmptyStringOrNull(value['architectureFamily']),
    architectureCode: nonEmptyStringOrNull(value['architectureCode']),
    architectureSource: nonEmptyStringOrNull(value['architectureSource']),
    sampledAt: numberOrNull(value['sampledAt']),
    detail: nonEmptyStringOrNull(value['detail']),
    availability: parseAvailability(value['availability']),
  };
}

function parseNpu(value: unknown): HostNpuMetrics | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) return null;
  return {
    id: nonEmptyStringOrNull(value['id']),
    vendor: nonEmptyStringOrNull(value['vendor']),
    name: nonEmptyStringOrNull(value['name']),
    source: nonEmptyStringOrNull(value['source']),
    backend: nonEmptyStringOrNull(value['backend']),
    status: nonEmptyStringOrNull(value['status']),
    luid: nonEmptyStringOrNull(value['luid']),
    pnpDeviceId: nonEmptyStringOrNull(value['pnpDeviceId']),
    persistentId: nonEmptyStringOrNull(value['persistentId']),
    identityMapping: nonEmptyStringOrNull(value['identityMapping']),
    identityMappingReason: nonEmptyStringOrNull(value['identityMappingReason']),
    utilizationPct: nonNegativeOrNull(value['utilizationPct']),
    memoryUsedBytes: nonNegativeOrNull(value['memoryUsedBytes']),
    memoryTotalBytes: nonNegativeOrNull(value['memoryTotalBytes']),
    memoryCapacityBytes: nonNegativeOrNull(value['memoryCapacityBytes']),
    memoryCapacitySource: nonEmptyStringOrNull(value['memoryCapacitySource']),
    memoryCapacityScope: nonEmptyStringOrNull(value['memoryCapacityScope']),
    memoryUsedScope: nonEmptyStringOrNull(value['memoryUsedScope']),
    memoryBudgetBytes: nonNegativeOrNull(value['memoryBudgetBytes']),
    memoryBudgetSegment: nonEmptyStringOrNull(value['memoryBudgetSegment']),
    memoryBudgetSource: nonEmptyStringOrNull(value['memoryBudgetSource']),
    memoryBudgetScope: nonEmptyStringOrNull(value['memoryBudgetScope']),
    memoryBudgetProcessId: nonNegativeOrNull(value['memoryBudgetProcessId']),
    memoryBudgetProcessName: nonEmptyStringOrNull(value['memoryBudgetProcessName']),
    memoryKind: nonEmptyStringOrNull(value['memoryKind']),
    driverVersion: nonEmptyStringOrNull(value['driverVersion']),
    firmwareVersion: nonEmptyStringOrNull(value['firmwareVersion']),
    firmwareImages: parseStringArray(value['firmwareImages']),
    runtimeVersion: nonEmptyStringOrNull(value['runtimeVersion']),
    runtimePluginVersion: nonEmptyStringOrNull(value['runtimePluginVersion']),
    runtimeSource: nonEmptyStringOrNull(value['runtimeSource']),
    compilerVersion: nonEmptyStringOrNull(value['compilerVersion']),
    compilerLoaderVersion: nonEmptyStringOrNull(value['compilerLoaderVersion']),
    compilerSource: nonEmptyStringOrNull(value['compilerSource']),
    installedCompilerVersion: nonEmptyStringOrNull(value['installedCompilerVersion']),
    installedCompilerLoaderVersion: nonEmptyStringOrNull(
      value['installedCompilerLoaderVersion'],
    ),
    installedCompilerSource: nonEmptyStringOrNull(value['installedCompilerSource']),
    loadedCompilerVersion: nonEmptyStringOrNull(value['loadedCompilerVersion']),
    loadedCompilerLoaderVersion: nonEmptyStringOrNull(
      value['loadedCompilerLoaderVersion'],
    ),
    loadedCompilerSource: nonEmptyStringOrNull(value['loadedCompilerSource']),
    modelCompilerProvenanceOwner: nonEmptyStringOrNull(
      value['modelCompilerProvenanceOwner'],
    ),
    modelCompilerType: nonEmptyStringOrNull(value['modelCompilerType']),
    modelCompilerVersion: nonEmptyStringOrNull(value['modelCompilerVersion']),
    modelCompilerDriverVersion: nonEmptyStringOrNull(
      value['modelCompilerDriverVersion'],
    ),
    modelCompilerSource: nonEmptyStringOrNull(value['modelCompilerSource']),
    sampledAt: numberOrNull(value['sampledAt']),
    detail: nonEmptyStringOrNull(value['detail']),
    availability: parseAvailability(value['availability']),
  };
}

function parseLusiLane(value: unknown): HostLusiLane | null {
  if (!isRecord(value)) return null;
  return {
    available:
      typeof value['available'] === 'boolean' ? value['available'] : null,
    provider: nonEmptyStringOrNull(value['provider']),
    backend: nonEmptyStringOrNull(value['backend']),
    model: nonEmptyStringOrNull(value['model']),
    device: nonEmptyStringOrNull(value['device']),
    status: nonEmptyStringOrNull(value['status']),
    runtimeStatus: nonEmptyStringOrNull(value['runtimeStatus']),
    detail: nonEmptyStringOrNull(value['detail']),
    policy: nonEmptyStringOrNull(value['policy']),
    policyAllowed:
      typeof value['policyAllowed'] === 'boolean' ? value['policyAllowed'] : null,
    policyReason: nonEmptyStringOrNull(value['policyReason']),
  };
}

function parseStringRecord(value: unknown): Record<string, string> | null {
  if (!isRecord(value)) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    const str = nonEmptyStringOrNull(v);
    if (str !== null) out[k] = str;
  }
  return Object.keys(out).length > 0 ? out : {};
}

function parseOrchestrator(value: unknown): LusiOrchestratorOverview | null {
  if (!isRecord(value)) return null;
  const schema = nonEmptyStringOrNull(value['schema']) ?? 'lusi.orchestrator.overview/v1';

  const physicalDevices: LusiOrchestratorPhysicalDevice[] = [];
  if (Array.isArray(value['physicalDevices'])) {
    for (const entry of value['physicalDevices']) {
      if (!isRecord(entry)) continue;
      const id = nonEmptyStringOrNull(entry['id']);
      if (!id) continue;
      const activeModels = Array.isArray(entry['activeModels'])
        ? entry['activeModels'].filter((item): item is string => typeof item === 'string' && item.length > 0)
        : [];
      physicalDevices.push({
        id,
        name: nonEmptyStringOrNull(entry['name']) ?? id,
        class: nonEmptyStringOrNull(entry['class']) ?? 'CPU',
        vendor: nonEmptyStringOrNull(entry['vendor']),
        vramUsedBytes: nonNegativeOrNull(entry['vramUsedBytes']),
        vramBudgetBytes: nonNegativeOrNull(entry['vramBudgetBytes']),
        sharedRamBytes: nonNegativeOrNull(entry['sharedRamBytes']),
        utilizationPct: numberOrNull(entry['utilizationPct']),
        healthGeneration: nonNegativeOrNull(entry['healthGeneration']),
        status: nonEmptyStringOrNull(entry['status']) ?? 'UNKNOWN',
        quarantineReason: nonEmptyStringOrNull(entry['quarantineReason']),
        activeWorkloads: nonNegativeOrNull(entry['activeWorkloads']),
        activeModels,
      });
    }
  }

  const priorityLanes: LusiOrchestratorPriorityLane[] = [];
  if (Array.isArray(value['priorityLanes'])) {
    for (const entry of value['priorityLanes']) {
      if (!isRecord(entry)) continue;
      const workload = nonEmptyStringOrNull(entry['workload']);
      if (!workload) continue;
      const steps: LusiOrchestratorStep[] = [];
      if (Array.isArray(entry['steps'])) {
        for (const step of entry['steps']) {
          if (!isRecord(step)) continue;
          steps.push({
            index: nonNegativeOrNull(step['index']) ?? steps.length,
            device: nonEmptyStringOrNull(step['device']),
            deviceClass: nonEmptyStringOrNull(step['deviceClass']),
            backend: nonEmptyStringOrNull(step['backend']),
            provider: nonEmptyStringOrNull(step['provider']),
            status: nonEmptyStringOrNull(step['status']) ?? 'unavailable',
            reason: nonEmptyStringOrNull(step['reason']),
          });
        }
      }
      priorityLanes.push({
        workload,
        label: nonEmptyStringOrNull(entry['label']) ?? workload,
        qos: nonEmptyStringOrNull(entry['qos']),
        defaultPlacement: nonEmptyStringOrNull(entry['defaultPlacement']),
        requestedPlacement: nonEmptyStringOrNull(entry['requestedPlacement']),
        activeStep: nonNegativeOrNull(entry['activeStep']),
        activeModel: nonEmptyStringOrNull(entry['activeModel']),
        activeDevice: nonEmptyStringOrNull(entry['activeDevice']),
        activeBackend: nonEmptyStringOrNull(entry['activeBackend']),
        activeProvider: nonEmptyStringOrNull(entry['activeProvider']),
        steps,
      });
    }
  }

  const loadedModels: LusiOrchestratorLoadedModel[] = [];
  if (Array.isArray(value['loadedModels'])) {
    for (const entry of value['loadedModels']) {
      if (!isRecord(entry)) continue;
      const id = nonEmptyStringOrNull(entry['id']);
      if (!id) continue;
      const laneSteps: LusiOrchestratorModelLaneStep[] = [];
      if (Array.isArray(entry['laneSteps'])) {
        for (const step of entry['laneSteps']) {
          if (!isRecord(step)) continue;
          const slot = nonEmptyStringOrNull(step['slot']);
          if (!slot) continue;
          laneSteps.push({
            slot,
            deviceClass: nonEmptyStringOrNull(step['deviceClass']) ?? slot,
            backend: nonEmptyStringOrNull(step['backend']) ?? 'cpu',
            state: nonEmptyStringOrNull(step['state']) ?? 'unavailable',
            highlighted: step['highlighted'] === true,
          });
        }
      }
      const residencyStr = nonEmptyStringOrNull(entry['residency']) ?? 'ABSENT';
      const resUpper = residencyStr.toUpperCase();
      const executionMeasured = entry['executionMeasured'] === true;
      const confirmedExec = executionMeasured || resUpper === 'ACTIVE' || resUpper === 'WARM_READY' || numberOrNull(entry['p50LatencyMs']) !== null;
      loadedModels.push({
        id,
        name: nonEmptyStringOrNull(entry['name']) ?? id,
        workload: nonEmptyStringOrNull(entry['workload']),
        residency: residencyStr,
        executionState: nonEmptyStringOrNull(entry['executionState']),
        executionMeasured,
        requestedPlacement: nonEmptyStringOrNull(entry['requestedPlacement']),
        actualBackend: nonEmptyStringOrNull(entry['actualBackend']) ?? (confirmedExec ? nonEmptyStringOrNull(entry['executionProvider']) : null),
        actualPhysicalDevice: nonEmptyStringOrNull(entry['actualPhysicalDevice']) ?? (confirmedExec ? nonEmptyStringOrNull(entry['physicalResourceId']) : null),
        artifact: nonEmptyStringOrNull(entry['artifact']),
        runtime: nonEmptyStringOrNull(entry['runtime']),
        provider: nonEmptyStringOrNull(entry['provider']),
        deviceId: nonEmptyStringOrNull(entry['deviceId']),
        deviceClass: nonEmptyStringOrNull(entry['deviceClass']),
        memoryBytes: nonNegativeOrNull(entry['memoryBytes']),
        p50LatencyMs: numberOrNull(entry['p50LatencyMs']),
        p95LatencyMs: numberOrNull(entry['p95LatencyMs']),
        rtf: numberOrNull(entry['rtf']),
        tokPerSec: numberOrNull(entry['tokPerSec']),
        migrationMode: nonEmptyStringOrNull(entry['migrationMode']),
        laneSteps,
        details: isRecord(entry['details']) ? entry['details'] : {},
      });
    }
  }

  const browserEndpoints: LusiOrchestratorBrowserEndpoint[] = [];
  if (Array.isArray(value['browserEndpoints'])) {
    for (const entry of value['browserEndpoints']) {
      if (!isRecord(entry)) continue;
      const client = nonEmptyStringOrNull(entry['client']) ?? nonEmptyStringOrNull(entry['clientName']) ?? 'browser';
      const adapterLuid = nonEmptyStringOrNull(entry['adapterLuid']) ?? nonEmptyStringOrNull(entry['dxgiAdapterLuid']);
      const adapterName = nonEmptyStringOrNull(entry['adapterName']) ?? nonEmptyStringOrNull(entry['correlatedResourceId']);
      const backend = nonEmptyStringOrNull(entry['backend']);
      const isLuidCorrelated = typeof entry['isLuidCorrelated'] === 'boolean' ? entry['isLuidCorrelated'] : null;
      const webgpuActive = typeof entry['webgpuActive'] === 'boolean'
        ? entry['webgpuActive']
        : (isLuidCorrelated === true || (backend !== null && backend.toLowerCase().includes('webgpu')));
      browserEndpoints.push({
        ...entry,
        client,
        clientName: nonEmptyStringOrNull(entry['clientName']),
        adapterLuid,
        dxgiAdapterLuid: nonEmptyStringOrNull(entry['dxgiAdapterLuid']),
        adapterName,
        correlatedResourceId: nonEmptyStringOrNull(entry['correlatedResourceId']),
        isLuidCorrelated,
        backend,
        modelId: nonEmptyStringOrNull(entry['modelId']),
        webgpuActive,
      });
    }
  }

  return {
    schema,
    version: nonEmptyStringOrNull(value['version']),
    authority: nonEmptyStringOrNull(value['authority']),
    physicalDevices,
    priorityLanes,
    loadedModels,
    browserEndpoints,
  };
}

const LOOPBACK_URL = /^http:\/\/(127\.0\.0\.1|localhost):(\d{1,5})(\/[^\s?#]*)?$/;
const LUSI_API_METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE', 'PATCH']);

function loopbackUrl(value: unknown, allowPath: boolean): string | null {
  if (typeof value !== 'string') return null;
  const match = LOOPBACK_URL.exec(value.trim());
  if (match === null) return null;
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
  const path = match[3] ?? '';
  if (path.includes('..')) return null;
  if (!allowPath && path !== '') return null;
  return `http://${match[1]}:${port}${path}`;
}

function parseLusiApis(value: unknown): HostLusiApi[] {
  if (!Array.isArray(value)) return [];
  const apis: HostLusiApi[] = [];
  for (const entry of value.slice(0, 16)) {
    if (!isRecord(entry)) continue;
    if (typeof entry['method'] !== 'string' || typeof entry['path'] !== 'string') continue;
    const method = entry['method'].trim().toUpperCase();
    const path = entry['path'].trim();
    if (!LUSI_API_METHODS.has(method)) continue;
    if (!path.startsWith('/') || path.length > 160 || path.includes('..')) continue;
    apis.push({
      method,
      path,
      description: nonEmptyStringOrNull(entry['description']),
      source: nonEmptyStringOrNull(entry['source']),
    });
  }
  return apis;
}

function parseLusiOllamaCompat(value: unknown): HostLusiOllamaCompat | null {
  if (!isRecord(value)) return null;
  return {
    available: typeof value['available'] === 'boolean' ? value['available'] : null,
    baseUrl: loopbackUrl(value['baseUrl'], false),
    model: nonEmptyStringOrNull(value['model']),
  };
}

function parseLusi(value: unknown): HostLusiMetrics | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) return null;
  const capabilities: Record<string, HostLusiLane> = {};
  if (isRecord(value['capabilities'])) {
    for (const [lane, entry] of Object.entries(value['capabilities'])) {
      const parsed = parseLusiLane(entry);
      if (parsed !== null) capabilities[lane] = parsed;
    }
  }
  const npuModels: HostLusiNpuModel[] = [];
  if (Array.isArray(value['npuModels'])) {
    for (const entry of value['npuModels']) {
      if (!isRecord(entry) || typeof entry['lane'] !== 'string') continue;
      npuModels.push({
        lane: entry['lane'],
        available:
          typeof entry['available'] === 'boolean' ? entry['available'] : null,
        model: nonEmptyStringOrNull(entry['model']),
        device: nonEmptyStringOrNull(entry['device']),
        backend: nonEmptyStringOrNull(entry['backend']),
        provider: nonEmptyStringOrNull(entry['provider']),
        detail: nonEmptyStringOrNull(entry['detail']),
      });
    }
  }
  return {
    state: nonEmptyStringOrNull(value['state']) ?? 'unknown',
    protocol: nonEmptyStringOrNull(value['protocol']),
    product: nonEmptyStringOrNull(value['product']),
    version: nonEmptyStringOrNull(value['version']),
    port: nonNegativeOrNull(value['port']),
    apiVersion: nonEmptyStringOrNull(value['apiVersion']),
    instanceId: nonEmptyStringOrNull(value['instanceId']),
    pid: nonNegativeOrNull(value['pid']),
    contractHash: nonEmptyStringOrNull(value['contractHash']),
    baseUrl: loopbackUrl(value['baseUrl'], false),
    modelsUrl: loopbackUrl(value['modelsUrl'], true),
    apis: parseLusiApis(value['apis']),
    ollamaCompat: parseLusiOllamaCompat(value['ollamaCompat']),
    startedAt: nonEmptyStringOrNull(value['startedAt']),
    source: nonEmptyStringOrNull(value['source']),
    discoveryPath: nonEmptyStringOrNull(value['discoveryPath']),
    sampledAt: numberOrNull(value['sampledAt']),
    reason: nonEmptyStringOrNull(value['reason']),
    policyMode: nonEmptyStringOrNull(value['policyMode']),
    policyVersion: nonEmptyStringOrNull(value['policyVersion']),
    capabilities,
    npuModels,
    readiness: isRecord(value['readiness']) ? value['readiness'] : null,
    laneErrors: parseStringRecord(value['laneErrors'] ?? value['lane_errors']),
    orchestrator: parseOrchestrator(value['orchestrator']),
    availability: parseAvailability(value['availability']),
  };
}

function parsePower(value: unknown): HostPowerStatus | null {
  if (!isRecord(value)) return null;
  const rawMode = value['mode'];
  const mode: HostPowerMode =
    rawMode === 'battery-saver' || rawMode === 'battery' ? rawMode : 'ac';
  return {
    onBattery: value['onBattery'] === true,
    batterySaver: value['batterySaver'] === true,
    hasBattery: value['hasBattery'] === true,
    charging: value['charging'] === true,
    batteryPct: nonNegativeOrNull(value['batteryPct']),
    mode,
    sampledAt: numberOrNull(value['sampledAt']),
  };
}

function parseResources(value: unknown): HostResourceSummary | null {
  if (!isRecord(value)) return null;
  const rawConsumers = Array.isArray(value['topProcesses']) ? value['topProcesses'] : [];
  const topProcesses: HostResourceConsumer[] = [];
  for (const item of rawConsumers) {
    if (!isRecord(item)) continue;
    const exe = nonEmptyStringOrNull(item['exe']);
    if (exe === null) continue;
    const pids = Array.isArray(item['pids'])
      ? item['pids'].filter((p): p is number => typeof p === 'number' && Number.isFinite(p))
      : [];
    topProcesses.push({
      exe,
      label: nonEmptyStringOrNull(item['label']) ?? exe,
      category: nonEmptyStringOrNull(item['category']) ?? 'Application',
      processCount: Math.max(1, Math.round(nonNegativeOrNull(item['processCount']) ?? 1)),
      cpuPct: nonNegativeOrNull(item['cpuPct']) ?? 0,
      memoryBytes: nonNegativeOrNull(item['memoryBytes']) ?? 0,
      memoryPct: nonNegativeOrNull(item['memoryPct']),
      pids,
    });
  }
  return {
    state: value['state'] === 'measured' ? 'measured' : 'unavailable',
    reason: nonEmptyStringOrNull(value['reason']),
    sampledAt: numberOrNull(value['sampledAt']),
    sampleDurationMs: nonNegativeOrNull(value['sampleDurationMs']),
    headline: nonEmptyStringOrNull(value['headline']),
    plainEnglish: nonEmptyStringOrNull(value['plainEnglish']),
    highlights: parseStringArray(value['highlights']),
    totalProcessCount: Math.max(0, Math.round(nonNegativeOrNull(value['totalProcessCount']) ?? 0)),
    totalAttributedCpuPct: nonNegativeOrNull(value['totalAttributedCpuPct']) ?? 0,
    topProcesses,
  };
}

export function parseHostMetrics(payload: unknown): HostMetrics {
  if (!isRecord(payload)) throw new Error('host metrics returned an unexpected payload');
  if (payload['schema'] !== 1) {
    throw new Error(`unsupported host metrics schema: ${String(payload['schema'])}`);
  }
  const gpu = parseGpu(payload['gpu']);
  const rawGpus = payload['gpus'];
  let gpus = Array.isArray(rawGpus)
    ? rawGpus.map(parseGpu).filter((device): device is HostGpuMetrics => device !== null)
    : [];
  if (gpus.length === 0) gpus = gpu === null ? [] : [gpu];
  return {
    schema: 1,
    generatedAt: numberOrNull(payload['generatedAt']),
    source: nonEmptyStringOrNull(payload['source']) ?? 'unknown',
    cpu: parseCpu(payload['cpu']),
    memory: parseMemory(payload['memory']),
    gpu,
    gpus,
    npu: parseNpu(payload['npu']),
    lusi: parseLusi(payload['lusi']),
    power: parsePower(payload['power']),
    resources: parseResources(payload['resources']),
  };
}

/** Used GPU memory percentage, derived only when both real byte counts exist. */
export function gpuMemoryPercent(gpu: HostGpuMetrics | null): number | null {
  if (gpu === null) return null;
  const used = gpu.memoryUsedBytes;
  const total = gpu.memoryCapacityBytes ?? gpu.memoryTotalBytes;
  if (used === null || total === null || total <= 0) return null;
  return (used / total) * 100;
}

/** Same derived percentage for CPU memory, from measured total/available. */
export function memoryUsedPercent(memory: HostMemoryMetrics | null): number | null {
  if (memory === null) return null;
  const total = memory.totalBytes;
  const available = memory.availableBytes;
  if (total === null || available === null || total <= 0) return null;
  const used = total - available;
  return used < 0 ? null : (used / total) * 100;
}

export function sampleFromMetrics(metrics: HostMetrics, receiptNow: number): HostSample {
  const memPct = memoryUsedPercent(metrics.memory);
  return {
    at: metrics.generatedAt ?? receiptNow,
    source: metrics.source,
    cpuPct: metrics.cpu?.utilizationPct ?? null,
    memoryPct: memPct === null ? null : Math.round(memPct * 10) / 10,
    gpuPct: metrics.gpu?.utilizationPct ?? null,
    gpuMemoryPct: gpuMemoryPercent(metrics.gpu),
    gpuTemperatureC: metrics.gpu?.temperatureC ?? null,
  };
}

function sameSample(a: HostSample, b: HostSample): boolean {
  return (
    a.at === b.at &&
    a.source === b.source &&
    a.cpuPct === b.cpuPct &&
    a.memoryPct === b.memoryPct &&
    a.gpuPct === b.gpuPct &&
    a.gpuMemoryPct === b.gpuMemoryPct &&
    a.gpuTemperatureC === b.gpuTemperatureC
  );
}

/**
 * Appends one real sample, capped to the newest `limit`. A repeated host
 * `generatedAt` (the host caches at most every 2 s) is not duplicated.
 */
export function appendHostSample(
  history: readonly HostSample[],
  sample: HostSample,
  limit = HOST_SAMPLE_LIMIT,
): readonly HostSample[] {
  const last = history[history.length - 1];
  if (last !== undefined && sameSample(last, sample)) return history;
  const next = [...history, sample];
  return next.length > limit ? next.slice(next.length - limit) : next;
}

interface ChartSeries {
  name: string;
  type: 'line';
  symbol: 'none';
  connectNulls: false;
  data: Array<number | null>;
  lineStyle: { width: number; type?: 'dashed'; color: string };
  itemStyle: { color: string };
}

/** Real utilization/memory series only; an all-null history yields no chart. */
export function buildHostChartOption(history: readonly HostSample[]): LatticeChartOption | null {
  if (history.length === 0) return null;
  const labels = history.map((sample) => formatClock(sample.at));
  const interval = Math.max(0, Math.ceil(labels.length / 6) - 1);
  const series: ChartSeries[] = [];

  const cpu = history.map((sample) => sample.cpuPct);
  if (cpu.some((value) => value !== null)) {
    series.push({
      name: 'cpu %',
      type: 'line',
      symbol: 'none',
      connectNulls: false,
      data: cpu,
      lineStyle: { width: 1.5, color: CHART_COLORS.accentStrong },
      itemStyle: { color: CHART_COLORS.accentStrong },
    });
  }
  const gpu = history.map((sample) => sample.gpuPct);
  if (gpu.some((value) => value !== null)) {
    series.push({
      name: 'gpu util %',
      type: 'line',
      symbol: 'none',
      connectNulls: false,
      data: gpu,
      lineStyle: { width: 1.5, color: CHART_COLORS.ok },
      itemStyle: { color: CHART_COLORS.ok },
    });
  }
  const gpuMemory = history.map((sample) => sample.gpuMemoryPct);
  if (gpuMemory.some((value) => value !== null)) {
    series.push({
      name: 'gpu memory %',
      type: 'line',
      symbol: 'none',
      connectNulls: false,
      data: gpuMemory,
      lineStyle: { width: 1.5, type: 'dashed', color: CHART_COLORS.warn },
      itemStyle: { color: CHART_COLORS.warn },
    });
  }
  if (series.length === 0) return null;

  return {
    animation: false,
    backgroundColor: 'transparent',
    textStyle: CHART_TEXT_STYLE,
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'line', lineStyle: { color: CHART_COLORS.grid } },
      backgroundColor: '#11151c',
      borderColor: CHART_COLORS.grid,
      textStyle: { color: CHART_COLORS.fg, fontSize: 10 },
    },
    legend: {
      top: 0,
      right: 0,
      itemWidth: 8,
      itemHeight: 8,
      textStyle: { color: CHART_COLORS.muted, fontSize: 9 },
    },
    grid: { left: 40, right: 12, top: 26, bottom: 20 },
    xAxis: {
      type: 'category',
      boundaryGap: false,
      data: labels,
      axisLine: { lineStyle: { color: CHART_COLORS.grid } },
      axisTick: { show: false },
      axisLabel: { color: CHART_COLORS.dim, fontSize: 9, interval },
    },
    yAxis: {
      type: 'value',
      minInterval: 1,
      splitLine: { lineStyle: { color: CHART_COLORS.grid } },
      axisLabel: { color: CHART_COLORS.dim, fontSize: 9, formatter: '{value}%' },
    },
    series,
  };
}

export type ResourceBarMetric = 'cpu' | 'memory';

/**
 * Horizontal bar chart of top workstation resource consumers (CPU % or Memory GB).
 */
export function buildResourceBarChartOption(
  consumers: readonly HostResourceConsumer[],
  metric: ResourceBarMetric,
): LatticeChartOption | null {
  const ranked = [...consumers]
    .sort((a, b) =>
      metric === 'memory' ? b.memoryBytes - a.memoryBytes : b.cpuPct - a.cpuPct,
    )
    .slice(0, 8);
  if (ranked.length === 0) return null;
  const ordered = [...ranked].reverse();
  const labels = ordered.map((item) =>
    item.processCount > 1 ? `${item.label} (${item.processCount})` : item.label,
  );
  const values = ordered.map((item) =>
    metric === 'memory'
      ? Math.round((item.memoryBytes / (1024 * 1024 * 1024)) * 100) / 100
      : Math.round(item.cpuPct * 10) / 10,
  );
  const maxVal = Math.max(...values, metric === 'memory' ? 1 : 10);
  const barColor =
    metric === 'memory' ? CHART_COLORS.warn : CHART_COLORS.accentStrong;

  return {
    animation: false,
    textStyle: CHART_TEXT_STYLE,
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      backgroundColor: '#11151c',
      borderColor: CHART_COLORS.grid,
      textStyle: { color: CHART_COLORS.fg, fontSize: 10 },
      valueFormatter: (value: unknown) => {
        const num = typeof value === 'number' ? value : Number(value);
        if (!Number.isFinite(num)) return '-';
        return metric === 'memory' ? `${num.toFixed(2)} GB` : `${num.toFixed(1)}%`;
      },
    },
    grid: { left: 148, right: 20, top: 8, bottom: 22 },
    xAxis: {
      type: 'value',
      min: 0,
      max: metric === 'cpu' ? Math.min(100, Math.ceil(maxVal / 10) * 10) : undefined,
      axisLabel: {
        color: CHART_COLORS.dim,
        fontSize: 9,
        formatter: metric === 'memory' ? '{value} GB' : '{value}%',
      },
      splitLine: { lineStyle: { color: CHART_COLORS.grid } },
    },
    yAxis: {
      type: 'category',
      data: labels,
      axisLine: { lineStyle: { color: CHART_COLORS.grid } },
      axisTick: { show: false },
      axisLabel: {
        color: CHART_COLORS.fg,
        fontSize: 10,
        width: 138,
        overflow: 'truncate',
      },
    },
    series: [
      {
        name: metric === 'memory' ? 'Memory (GB)' : 'CPU %',
        type: 'bar',
        data: values,
        barMaxWidth: 16,
        itemStyle: {
          color: barColor,
          borderRadius: [0, 3, 3, 0],
        },
      },
    ],
  };
}

/**
 * Live CPU %, Memory %, and GPU % timeline for the Workstation Resources module.
 */
export function buildResourceTimelineChartOption(
  history: readonly HostSample[],
): LatticeChartOption | null {
  if (history.length === 0) return null;
  const labels = history.map((sample) => formatClock(sample.at));
  const interval = Math.max(0, Math.ceil(labels.length / 6) - 1);
  const series: ChartSeries[] = [];

  const cpu = history.map((sample) => sample.cpuPct);
  if (cpu.some((value) => value !== null)) {
    series.push({
      name: 'CPU %',
      type: 'line',
      symbol: 'none',
      connectNulls: false,
      data: cpu,
      lineStyle: { width: 1.75, color: CHART_COLORS.accentStrong },
      itemStyle: { color: CHART_COLORS.accentStrong },
    });
  }
  const mem = history.map((sample) => sample.memoryPct);
  if (mem.some((value) => value !== null)) {
    series.push({
      name: 'Memory %',
      type: 'line',
      symbol: 'none',
      connectNulls: false,
      data: mem,
      lineStyle: { width: 1.5, color: CHART_COLORS.warn },
      itemStyle: { color: CHART_COLORS.warn },
    });
  }
  const gpu = history.map((sample) => sample.gpuPct);
  if (gpu.some((value) => value !== null)) {
    series.push({
      name: 'GPU %',
      type: 'line',
      symbol: 'none',
      connectNulls: false,
      data: gpu,
      lineStyle: { width: 1.5, color: CHART_COLORS.ok },
      itemStyle: { color: CHART_COLORS.ok },
    });
  }
  if (series.length === 0) return null;

  return {
    animation: false,
    textStyle: CHART_TEXT_STYLE,
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'line', lineStyle: { color: CHART_COLORS.grid } },
      backgroundColor: '#11151c',
      borderColor: CHART_COLORS.grid,
      textStyle: { color: CHART_COLORS.fg, fontSize: 10 },
    },
    legend: {
      top: 0,
      right: 0,
      itemWidth: 8,
      itemHeight: 8,
      textStyle: { color: CHART_COLORS.muted, fontSize: 9 },
    },
    grid: { left: 40, right: 12, top: 26, bottom: 20 },
    xAxis: {
      type: 'category',
      boundaryGap: false,
      data: labels,
      axisLine: { lineStyle: { color: CHART_COLORS.grid } },
      axisTick: { show: false },
      axisLabel: { color: CHART_COLORS.dim, fontSize: 9, interval },
    },
    yAxis: {
      type: 'value',
      min: 0,
      max: 100,
      splitLine: { lineStyle: { color: CHART_COLORS.grid } },
      axisLabel: { color: CHART_COLORS.dim, fontSize: 9, formatter: '{value}%' },
    },
    series,
  };
}

export interface HostMetricsReadResult {
  metrics: HostMetrics;
  /** Shell receipt time, not a fabricated host timestamp. */
  fetchedAt: number;
}

/** The host does not expose /lattice/api/host-metrics (404/feature absent). */
export class HostMetricsUnavailableError extends Error {
  readonly code = 'unsupported';
  constructor(message: string) {
    super(message);
    this.name = 'HostMetricsUnavailableError';
  }
}

export interface HostMetricsReaderOptions {
  url?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  cacheTtlMs?: number;
  now?: () => number;
}

/**
 * One-shot cached reader for shells that need a sanitised host sample on
 * demand (extension bridge) instead of a polling Vue store. It performs the
 * same same-origin fetch and `parseHostMetrics` bounds as the store, with an
 * in-flight dedupe and a short cache so two panels cannot stampede the host.
 */
export class HostMetricsReader {
  private readonly url: string;
  private readonly fetchImpl: typeof fetch | null;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly now: () => number;
  private cached: { at: number; value: HostMetricsReadResult } | null = null;
  private inFlight: Promise<HostMetricsReadResult> | null = null;

  constructor(options: HostMetricsReaderOptions = {}) {
    this.url = options.url ?? '/lattice/api/host-metrics';
    this.fetchImpl =
      options.fetchImpl ??
      (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
    this.timeoutMs = options.timeoutMs ?? 8_000;
    this.cacheTtlMs = options.cacheTtlMs ?? 1_000;
    this.now = options.now ?? (() => Date.now());
  }

  async read(force = false): Promise<HostMetricsReadResult> {
    const now = this.now();
    if (!force && this.cached !== null && now - this.cached.at <= this.cacheTtlMs) {
      return this.cached.value;
    }
    if (this.inFlight !== null) return this.inFlight;
    this.inFlight = this.fetchOnce()
      .then((value) => {
        this.cached = { at: this.now(), value };
        return value;
      })
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }

  private async fetchOnce(): Promise<HostMetricsReadResult> {
    if (this.fetchImpl === null) {
      throw new HostMetricsUnavailableError('fetch is unavailable in this runtime');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(this.url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        credentials: 'same-origin',
        signal: controller.signal,
      });
      if (response.status === 404) {
        throw new HostMetricsUnavailableError('host metrics endpoint is not wired by this host');
      }
      if (!response.ok) throw new Error(`host metrics failed: HTTP ${response.status}`);
      const payload: unknown = await response.json();
      return { metrics: parseHostMetrics(payload), fetchedAt: this.now() };
    } catch (error) {
      if (isAbortError(error)) {
        throw new Error(`host metrics timed out after ${this.timeoutMs} ms`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}

export function createHostMetricsReader(
  options: HostMetricsReaderOptions = {},
): HostMetricsReader {
  return new HostMetricsReader(options);
}

export interface HostMetricsStoreOptions {
  url?: string;
  fetchImpl?: typeof fetch;
  intervalMs?: number;
  historyLimit?: number;
  now?: () => number;
}

/**
 * Panel-scoped poller: one request per interval, aborted on unmount. A 404 is
 * an explicit "not wired by this host" state, not an error to retry forever.
 */
export class HostMetricsStore {
  readonly metrics: ShallowRef<HostMetrics | null> = shallowRef(null);
  readonly history: ShallowRef<readonly HostSample[]> = shallowRef<readonly HostSample[]>([]);
  readonly error: ShallowRef<string | null> = shallowRef(null);
  readonly stale: ShallowRef<boolean> = shallowRef(false);
  readonly loading: ShallowRef<boolean> = shallowRef(false);
  readonly unsupported: ShallowRef<boolean> = shallowRef(false);
  readonly lastFetchedAt: ShallowRef<number | null> = shallowRef(null);

  private readonly url: string;
  private readonly fetchImpl: typeof fetch | null;
  private readonly intervalMs: number;
  private readonly historyLimit: number;
  private readonly now: () => number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private controller: AbortController | null = null;
  private visibilityHandler: (() => void) | null = null;
  private inFlight = false;
  private running = false;
  private disposed = false;

  constructor(options: HostMetricsStoreOptions = {}) {
    this.url = options.url ?? '/lattice/api/host-metrics';
    this.fetchImpl =
      options.fetchImpl ??
      // `fetch` must keep its Window receiver in a real browser.
      (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
    this.intervalMs = options.intervalMs ?? HOST_METRICS_INTERVAL_MS;
    this.historyLimit = options.historyLimit ?? HOST_SAMPLE_LIMIT;
    this.now = options.now ?? (() => Date.now());
  }

  private scheduleNext(): void {
    if (this.disposed || !this.running) return;
    if (this.timer !== null) clearTimeout(this.timer);
    const delay = adaptivePollDelayMs(this.intervalMs, 10_000, 15_000);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.disposed || !this.running) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        this.scheduleNext();
        return;
      }
      void this.refresh().finally(() => {
        this.scheduleNext();
      });
    }, delay);
  }

  start(): void {
    if (this.disposed || this.running) return;
    this.running = true;
    void this.refresh().finally(() => {
      this.scheduleNext();
    });
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      this.visibilityHandler = () => {
        if (document.visibilityState === 'visible') {
          void this.refresh().finally(() => {
            this.scheduleNext();
          });
        }
      };
      document.addEventListener('visibilitychange', this.visibilityHandler);
    }
  }

  async refresh(): Promise<void> {
    if (this.disposed || this.inFlight) return;
    if (this.fetchImpl === null) {
      this.error.value = 'fetch is unavailable in this runtime';
      return;
    }
    this.inFlight = true;
    this.loading.value = true;
    const controller = new AbortController();
    this.controller = controller;
    try {
      const response = await this.fetchImpl(this.url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        credentials: 'same-origin',
        signal: controller.signal,
      });
      if (response.status === 404) {
        if (this.disposed || controller.signal.aborted) return;
        this.unsupported.value = true;
        this.metrics.value = null;
        this.history.value = [];
        this.error.value = null;
        this.stale.value = false;
        this.lastFetchedAt.value = null;
        return;
      }
      if (!response.ok) throw new Error(`host metrics failed: HTTP ${response.status}`);
      const payload: unknown = await response.json();
      const metrics = parseHostMetrics(payload);
      if (this.disposed || controller.signal.aborted) return;
      if (metrics.power !== null) {
        setHostPowerMode(metrics.power.mode);
      }
      const receipt = this.now();
      this.metrics.value = metrics;
      this.history.value = appendHostSample(
        this.history.value,
        sampleFromMetrics(metrics, receipt),
        this.historyLimit,
      );
      this.unsupported.value = false;
      this.lastFetchedAt.value = receipt;
      this.error.value = null;
      this.stale.value = false;
    } catch (error) {
      if (this.disposed || controller.signal.aborted || isAbortError(error)) return;
      this.error.value = error instanceof Error ? error.message : 'host metrics failed';
      if (this.metrics.value !== null) this.stale.value = true;
    } finally {
      if (this.controller === controller) this.controller = null;
      this.inFlight = false;
      this.loading.value = false;
      if (this.running && !this.disposed) this.scheduleNext();
    }
  }

  stop(): void {
    this.running = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.visibilityHandler !== null && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityHandler);
      this.visibilityHandler = null;
    }
    if (this.controller !== null) {
      this.controller.abort();
      this.controller = null;
    }
    this.inFlight = false;
    this.loading.value = false;
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
  }
}
