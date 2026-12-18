<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted } from 'vue';
import type { LatticeChartOption } from '../../charts/echarts';
import {
  HOST_METRICS_INTERVAL_MS,
  HOST_SAMPLE_LIMIT,
  HostMetricsStore,
  buildHostChartOption,
  gpuMemoryPercent,
  memoryUsedPercent,
  type HostAvailability,
  type HostGpuMetrics,
  type HostLusiLane,
  type HostLusiMetrics,
  type HostNpuMetrics,
} from '../../host/host-metrics';
import { useNow } from '../../shell/useNow';
import NaiTickerText from '../../ticker/NaiTickerText.vue';
import LazyChart from '../../ui/LazyChart.vue';
import CpuObservability from './CpuObservability.vue';
import {
  formatAge,
  formatBytes,
  formatCount,
  formatDateTime,
  formatPercent,
} from '../../ui/format';

defineProps<{ instanceId?: string }>();

const store = new HostMetricsStore();
const now = useNow();

const metrics = store.metrics;
const history = store.history;
const error = store.error;
const stale = store.stale;
const loading = store.loading;
const unsupported = store.unsupported;
const lastFetchedAt = store.lastFetchedAt;

const age = computed(() => formatAge(lastFetchedAt.value, now.value));
/**
 * Every host-reported adapter. `parseHostMetrics` already folds a legacy `gpu`
 * into `gpus`; this second fallback keeps hand-built/host-payload edge cases
 * honest without rendering an empty list over a real primary device. The
 * legacy `gpu` field remains the single primary sampler behind the chart.
 */
const gpuDevices = computed<HostGpuMetrics[]>(() => {
  const list = metrics.value?.gpus ?? [];
  if (list.length > 0) return list;
  const legacy = metrics.value?.gpu;
  return legacy === null || legacy === undefined ? [] : [legacy];
});
const npu = computed<HostNpuMetrics | null>(() => metrics.value?.npu ?? null);
const lusi = computed<HostLusiMetrics | null>(() => metrics.value?.lusi ?? null);
const lusiLanes = computed(() =>
  Object.entries(lusi.value?.capabilities ?? {})
    .map(([lane, capability]) => ({ lane, ...capability }))
    .sort((left, right) => left.lane.localeCompare(right.lane)),
);
const lusiBaseUrl = computed(() => {
  if (lusi.value?.baseUrl !== null && lusi.value?.baseUrl !== undefined) {
    return lusi.value.baseUrl;
  }
  const port = lusi.value?.port;
  return typeof port === 'number' ? `http://127.0.0.1:${port}` : null;
});
const lusiApis = computed(() => lusi.value?.apis ?? []);
const lusiLaneErrors = computed(() => Object.entries(lusi.value?.laneErrors ?? {}));
const lusiOrchestrator = computed(() => lusi.value?.orchestrator ?? null);
const lusiReadinessSummary = computed(() => {
  const readiness = lusi.value?.readiness;
  if (!readiness || typeof readiness !== 'object') return null;
  const overall = (readiness as Record<string, unknown>)['overall'];
  if (overall && typeof overall === 'object') {
    const rec = overall as Record<string, unknown>;
    const state = typeof rec['state'] === 'string' ? rec['state'] : rec['ok'] === true ? 'ready' : rec['ok'] === false ? 'degraded' : null;
    if (state) return state;
  }
  return typeof (readiness as Record<string, unknown>)['state'] === 'string'
    ? ((readiness as Record<string, unknown>)['state'] as string)
    : null;
});

function lusiLaneState(lane: HostLusiLane): 'ready' | 'unavailable' | 'stale' | 'unknown' {
  if (lusi.value?.state !== 'live') return 'stale';
  if (lane.available === true) return 'ready';
  if (lane.available === false) return 'unavailable';
  return 'unknown';
}
const ramPct = computed(() => memoryUsedPercent(metrics.value?.memory ?? null));
const memoryUsedBytes = computed(() => {
  const memory = metrics.value?.memory;
  if (memory === null || memory === undefined) return null;
  if (memory.totalBytes === null || memory.availableBytes === null) return null;
  const used = memory.totalBytes - memory.availableBytes;
  return used >= 0 ? used : null;
});

const sourceTone = computed(() => {
  const source = metrics.value?.source ?? 'unknown';
  if (source === 'none') return 'muted';
  if (source === 'nvidia-smi') return 'ok';
  return 'default';
});

const chartOption = computed<LatticeChartOption | null>(() =>
  buildHostChartOption(history.value),
);
const sampleCount = computed(() => history.value.length);
const generatedLabel = computed(() => formatDateTime(metrics.value?.generatedAt ?? null));

function refresh(): void {
  void store.refresh();
}

function percentWidth(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '0%';
  return `${Math.max(0, Math.min(100, value))}%`;
}

/** A device exposes its own utilization/memory/temperature only when measured. */
function hasGpuMetrics(device: HostGpuMetrics): boolean {
  return (
    device.utilizationPct !== null ||
    device.memoryUsedBytes !== null ||
    device.memoryTotalBytes !== null ||
    device.temperatureC !== null
  );
}

function hasGpuMemory(device: HostGpuMetrics): boolean {
  return (
    device.memoryUsedBytes !== null ||
    device.memoryCapacityBytes !== null ||
    device.memoryTotalBytes !== null
  );
}

function deviceMeta(vendor: string | null, source: string | null): string {
  const parts = [vendor, source].filter(
    (part): part is string => part !== null && part.length > 0,
  );
  return parts.length > 0 ? parts.join(' · ') : 'vendor/source not reported';
}

function availabilityReason(
  device: { availability?: HostAvailability },
  key: string,
): string | null {
  const entry = device.availability?.[key];
  if (entry === undefined || entry.state === 'measured') return null;
  return entry.reason ?? 'not exposed by this host API';
}

function hasExtendedProvenance(device: {
  backend?: string | null;
  availability?: HostAvailability;
}): boolean {
  return (
    (device.backend !== null && device.backend !== undefined) ||
    Object.keys(device.availability ?? {}).length > 0
  );
}

function gpuGaps(device: HostGpuMetrics): Array<{ label: string; reason: string }> {
  const gaps: Array<{ label: string; reason: string }> = [];
  if (device.utilizationPct === null) {
    gaps.push({
      label: 'utilization',
      reason: availabilityReason(device, 'utilizationPct') ?? 'not exposed by this host API',
    });
  }
  if (device.memoryUsedBytes === null) {
    gaps.push({
      label: 'memory used',
      reason: availabilityReason(device, 'memory') ?? 'not exposed by this host API',
    });
  }
  if (device.memoryCapacityBytes === null && device.memoryTotalBytes === null) {
    gaps.push({
      label: 'memory capacity',
      reason: availabilityReason(device, 'memoryCapacity') ?? 'not exposed by this host API',
    });
  }
  if (device.temperatureC === null) {
    gaps.push({
      label: 'temperature',
      reason: availabilityReason(device, 'temperature') ?? 'not exposed by this host API',
    });
  }
  if (hasExtendedProvenance(device)) {
    if (device.memoryBudgetBytes === null) {
      gaps.push({
        label: 'memory budget',
        reason: availabilityReason(device, 'memoryBudget') ?? 'not exposed by this host API',
      });
    }
    if (device.driverVersion === null) {
      gaps.push({
        label: 'driver',
        reason: availabilityReason(device, 'driver') ?? 'not exposed by this host API',
      });
    }
    if (device.architectureFamily === null) {
      gaps.push({
        label: 'architecture',
        reason: availabilityReason(device, 'architecture') ?? 'not exposed by this host API',
      });
    }
    if (device.persistentId === null) {
      gaps.push({
        label: 'identity',
        reason: availabilityReason(device, 'identity') ?? 'not exposed by this host API',
      });
    }
  }
  return gaps;
}

function npuGaps(npu: HostNpuMetrics): Array<{ label: string; reason: string }> {
  const gaps: Array<{ label: string; reason: string }> = [];
  if (npu.utilizationPct === null) {
    gaps.push({
      label: 'utilization',
      reason: availabilityReason(npu, 'utilizationPct') ?? 'not exposed by this host API',
    });
  }
  if (npu.memoryUsedBytes === null) {
    gaps.push({
      label: 'memory',
      reason: availabilityReason(npu, 'memory') ?? 'not exposed by this host API',
    });
  }
  if (hasExtendedProvenance(npu)) {
    if (npu.memoryCapacityBytes === null) {
      gaps.push({
        label: 'memory capacity',
        reason: availabilityReason(npu, 'memoryCapacity') ?? 'not exposed by this host API',
      });
    }
    if (npu.memoryBudgetBytes === null) {
      gaps.push({
        label: 'memory budget',
        reason: availabilityReason(npu, 'memoryBudget') ?? 'not exposed by this host API',
      });
    }
    if (npu.runtimeVersion === null) {
      gaps.push({
        label: 'runtime',
        reason: availabilityReason(npu, 'runtime') ?? 'not exposed by this host API',
      });
    }
    if (npu.installedCompilerVersion === null && npu.compilerVersion === null) {
      gaps.push({
        label: 'installed compiler',
        reason: availabilityReason(npu, 'compilerInstalled') ?? 'not exposed by this host API',
      });
    }
    if (npu.loadedCompilerVersion === null) {
      gaps.push({
        label: 'loaded compiler',
        reason: availabilityReason(npu, 'compilerLoaded') ?? 'not exposed by this host API',
      });
    }
    if (npu.modelCompilerVersion === null) {
      gaps.push({
        label: 'model compiler',
        reason: availabilityReason(npu, 'compilerModel') ?? 'not exposed by this host API',
      });
    }
    if (npu.driverVersion === null) {
      gaps.push({
        label: 'driver',
        reason: availabilityReason(npu, 'driver') ?? 'not exposed by this host API',
      });
    }
    if (npu.firmwareVersion === null) {
      gaps.push({
        label: 'firmware',
        reason: availabilityReason(npu, 'firmware') ?? 'not exposed by this host API',
      });
    }
  }
  return gaps;
}

/** Keep the metadata grid compact; the full reason belongs in the gaps list. */
function npuFact(value: string | null): string {
  return value ?? 'not exposed';
}

function gpuFact(value: string | null): string {
  return value ?? 'not exposed';
}

function byteFact(value: number | null): string {
  return value === null ? 'not exposed' : formatBytes(value);
}

function shortPnp(value: string | null): string {
  if (value === null) return 'not exposed';
  const match = /(VEN_[0-9A-Fa-f]{4}&DEV_[0-9A-Fa-f]{4})/.exec(value);
  return match?.[1] ?? value;
}

function identityLabel(device: {
  pnpDeviceId: string | null;
  identityMapping: string | null;
}): string {
  if (device.pnpDeviceId !== null) return shortPnp(device.pnpDeviceId);
  if (device.identityMapping === 'ambiguous') return 'ambiguous';
  if (device.identityMapping === 'unmatched') return 'unmatched';
  return 'not exposed';
}

function budgetLabel(device: {
  memoryBudgetBytes: number | null;
  memoryBudgetSegment: string | null;
  memoryBudgetProcessId: number | null;
}): string {
  if (device.memoryBudgetBytes === null) return 'not exposed';
  const segment =
    device.memoryBudgetSegment === 'local-unified'
      ? 'unified'
      : (device.memoryBudgetSegment ?? '');
  const process =
    device.memoryBudgetProcessId === null ? '' : ` · PID ${device.memoryBudgetProcessId}`;
  return `${formatBytes(device.memoryBudgetBytes)}${segment.length > 0 ? ` (${segment})` : ''}${process}`;
}

function processLabel(device: {
  memoryBudgetProcessId: number | null;
  memoryBudgetProcessName: string | null;
}): string {
  if (device.memoryBudgetProcessId === null) return 'process not reported';
  return `PID ${device.memoryBudgetProcessId}${
    device.memoryBudgetProcessName === null ? '' : ` · ${device.memoryBudgetProcessName}`
  }`;
}

function budgetScopeTitle(device: {
  memoryBudgetSource: string | null;
  memoryBudgetScope: string | null;
  memoryBudgetSegment: string | null;
  memoryBudgetProcessId: number | null;
  memoryBudgetProcessName: string | null;
}): string {
  return [
    device.memoryBudgetSource ?? 'DXGI QueryVideoMemoryInfo',
    device.memoryBudgetScope ?? 'scope not reported',
    device.memoryBudgetSegment ?? 'segment not reported',
    processLabel(device),
    'process-local budget, not system-wide GPU usage',
  ].join(' · ');
}

function memoryCardLabel(device: HostGpuMetrics): string {
  const kind = device.memoryKind === 'shared' ? 'shared memory' : 'memory';
  return device.memoryUsedScope === null ? kind : `${kind} (${device.memoryUsedScope})`;
}

onMounted(() => store.start());
onBeforeUnmount(() => store.dispose());
</script>

<template>
  <section class="host-panel" aria-label="Host CPU, memory and GPU measurements">
    <div class="panel-toolbar">
      <span class="panel-title">host &amp; gpu</span>
      <span class="source-chip" :class="`tone--${sourceTone}`">
        source {{ metrics?.source ?? 'unknown' }}
      </span>
      <span class="panel-meta nai-numbers">
        {{ formatCount(sampleCount) }}/{{ formatCount(HOST_SAMPLE_LIMIT) }} samples ·
        {{ Math.round(HOST_METRICS_INTERVAL_MS / 1000) }}s poll
      </span>
      <span class="toolbar-spacer" />
      <span v-if="stale" class="tone--warn">stale · {{ age }}</span>
      <span v-else-if="error !== null" class="tone--bad" :title="error">host metrics error</span>
      <span v-else class="panel-meta">measured {{ age }}</span>
      <button type="button" :disabled="loading" @click="refresh">REFRESH</button>
    </div>

    <div v-if="unsupported" class="panel-state panel-state--unsupported" role="status">
      <strong>host metrics not wired</strong>
      <span>
        This host does not serve <code>/lattice/api/host-metrics</code> (HTTP 404). No CPU, memory
        or GPU value is invented here.
      </span>
    </div>
    <div v-else-if="metrics === null && error !== null" class="panel-state panel-state--error" role="alert">
      <span>{{ error }}</span>
      <button type="button" @click="refresh">RETRY</button>
    </div>
    <div v-else-if="metrics === null" class="panel-state">
      <span v-if="loading">Loading host measurements…</span>
      <span v-else>Host measurements are unavailable.</span>
    </div>

    <div v-else class="host-scroll nai-scroll">
      <section class="block block--devices">
        <div class="block-head">
          <h2>gpu</h2>
          <span v-if="gpuDevices.length === 0" class="gpu-absent">no GPU sampler on this host</span>
          <span v-else class="panel-meta">
            {{ formatCount(gpuDevices.length) }} adapter{{ gpuDevices.length === 1 ? '' : 's' }}
          </span>
          <span v-if="metrics.source === 'none'" class="gpu-absent">source none</span>
          <span v-else class="panel-meta">{{ metrics.source }}</span>
          <span class="toolbar-spacer" />
          <span class="panel-meta">sample {{ generatedLabel }}</span>
        </div>

        <div v-if="gpuDevices.length === 0" class="honest-gap" role="status">
          The host reported <code>"gpu": null</code>. GPU utilization, memory and temperature stay
          unknown; nothing is synthesized.
        </div>
        <div v-else class="device-list">
          <article
            v-for="(device, index) in gpuDevices"
            :key="device.id ?? `gpu-${index}`"
            class="device-block"
            :data-device-id="device.id ?? undefined"
          >
            <div class="device-head">
              <span class="device-name">
                <NaiTickerText class="device-ticker" :value="device.name ?? 'name not reported'" kind="hardware" />
              </span>
              <span class="device-meta">{{ deviceMeta(device.vendor, device.source) }}</span>
            </div>

            <div v-if="hasGpuMetrics(device)" class="card-grid">
              <article v-if="device.utilizationPct !== null" class="metric-card">
                <span class="metric-label">utilization</span>
                <span class="metric-value nai-numbers">{{ formatPercent(device.utilizationPct) }}</span>
                <span class="meter" aria-hidden="true">
                  <i :style="{ width: percentWidth(device.utilizationPct) }" />
                </span>
              </article>
              <article v-if="hasGpuMemory(device)" class="metric-card">
                <span class="metric-label">{{ memoryCardLabel(device) }}</span>
                <span class="metric-value nai-numbers">
                  {{ formatBytes(device.memoryUsedBytes) }} /
                  {{ formatBytes(device.memoryCapacityBytes ?? device.memoryTotalBytes) }}
                </span>
                <span v-if="gpuMemoryPercent(device) !== null" class="meter" aria-hidden="true">
                  <i :style="{ width: percentWidth(gpuMemoryPercent(device)) }" />
                </span>
                <span v-if="gpuMemoryPercent(device) !== null" class="metric-hint nai-numbers">
                  {{ formatPercent(gpuMemoryPercent(device)) }} of capacity
                </span>
                <span v-else class="metric-hint">capacity not exposed</span>
              </article>
              <article v-if="device.temperatureC !== null" class="metric-card">
                <span class="metric-label">temperature</span>
                <span class="metric-value nai-numbers">{{ device.temperatureC }} °C</span>
              </article>
            </div>
            <div v-else class="honest-gap honest-gap--device" role="status">
              No GPU utilization, memory or temperature was measured for this adapter.
            </div>

            <dl
              v-if="
                device.driverVersion !== null ||
                device.memoryKind !== null ||
                device.architectureFamily !== null ||
                device.persistentId !== null ||
                device.identityMapping !== null ||
                device.memoryBudgetBytes !== null ||
                device.sampledAt !== null
              "
              class="device-facts"
            >
              <div class="device-fact">
                <dt>architecture</dt>
                <dd :title="device.architectureSource ?? availabilityReason(device, 'architecture') ?? ''">
                  {{ gpuFact(device.architectureFamily) }}
                </dd>
              </div>
              <div class="device-fact">
                <dt>device id</dt>
                <dd :title="device.identityMappingReason ?? device.persistentId ?? ''">
                  {{ identityLabel(device) }}
                </dd>
              </div>
              <div class="device-fact">
                <dt>driver</dt>
                <dd
                  :class="{ 'device-fact--missing': device.driverVersion === null }"
                  :title="availabilityReason(device, 'driver') ?? ''"
                >
                  {{ gpuFact(device.driverVersion) }}
                </dd>
              </div>
              <div v-if="device.memoryKind !== null" class="device-fact">
                <dt>memory pool</dt>
                <dd>{{ device.memoryKind }}</dd>
              </div>
              <div class="device-fact">
                <dt>memory budget (process budget)</dt>
                <dd :title="budgetScopeTitle(device)">
                  {{ budgetLabel(device) }}
                </dd>
              </div>
              <div class="device-fact">
                <dt>process usage</dt>
                <dd :title="budgetScopeTitle(device)">
                  {{ byteFact(device.memoryBudgetUsageBytes) }}
                </dd>
              </div>
              <div class="device-fact">
                <dt>sample</dt>
                <dd class="nai-numbers">
                  {{ formatDateTime(device.sampledAt ?? metrics?.generatedAt ?? null) }}
                </dd>
              </div>
            </dl>

            <ul v-if="gpuGaps(device).length > 0" class="device-gaps" role="status">
              <li v-for="gap in gpuGaps(device)" :key="gap.label">
                <strong>{{ gap.label }}</strong> — {{ gap.reason }}
              </li>
            </ul>
          </article>
        </div>
      </section>

      <section v-if="npu !== null" class="block block--devices">
        <div class="block-head">
          <h2>npu</h2>
          <span class="panel-meta">{{ deviceMeta(npu.vendor, npu.source) }}</span>
          <span class="toolbar-spacer" />
          <span class="panel-meta">sample {{ generatedLabel }}</span>
        </div>

        <article class="device-block device-block--npu" :data-device-id="npu.id ?? undefined">
          <div class="device-head">
            <span class="device-name">
              <NaiTickerText class="device-ticker" :value="npu.name ?? 'NPU name not reported'" kind="hardware" />
            </span>
            <span v-if="npu.status !== null" class="device-status">{{ npu.status }}</span>
            <span class="device-meta">{{ deviceMeta(npu.vendor, npu.source) }}</span>
          </div>
          <div v-if="npu.utilizationPct !== null || npu.memoryUsedBytes !== null" class="card-grid">
            <article v-if="npu.utilizationPct !== null" class="metric-card">
              <span class="metric-label">utilization</span>
              <span class="metric-value nai-numbers">{{ formatPercent(npu.utilizationPct) }}</span>
              <span class="meter" aria-hidden="true">
                <i :style="{ width: percentWidth(npu.utilizationPct) }" />
              </span>
            </article>
            <article v-if="npu.memoryUsedBytes !== null" class="metric-card">
              <span class="metric-label">
                {{ npu.memoryKind === 'shared' ? 'shared memory used' : 'memory used' }}
                ({{ npu.memoryUsedScope ?? 'scope not reported' }})
              </span>
              <span class="metric-value nai-numbers">{{ formatBytes(npu.memoryUsedBytes) }}</span>
              <span v-if="npu.memoryCapacityBytes !== null" class="metric-hint nai-numbers">
                / {{ formatBytes(npu.memoryCapacityBytes) }} capacity
              </span>
              <span v-else class="metric-hint">capacity not exposed</span>
            </article>
          </div>

          <dl class="device-facts device-facts--npu">
            <div class="device-fact">
              <dt>status</dt>
              <dd>{{ npu.status ?? 'unknown' }}</dd>
            </div>
            <div class="device-fact">
              <dt>vendor</dt>
              <dd>{{ npu.vendor ?? 'unknown' }}</dd>
            </div>
            <div class="device-fact">
              <dt>device</dt>
              <dd>{{ npu.name ?? 'unknown' }}</dd>
            </div>
            <div class="device-fact">
              <dt>device id</dt>
              <dd :title="npu.persistentId ?? ''">{{ shortPnp(npu.pnpDeviceId) }}</dd>
            </div>
            <div class="device-fact">
              <dt>runtime</dt>
              <dd :title="npu.runtimeSource ?? availabilityReason(npu, 'runtime') ?? ''">
                {{ npuFact(npu.runtimeVersion) }}
              </dd>
            </div>
            <div class="device-fact device-fact--compiler">
              <dt>installed compiler</dt>
              <dd
                :title="npu.installedCompilerSource ?? npu.compilerSource ?? availabilityReason(npu, 'compilerInstalled') ?? ''"
              >
                {{ npuFact(npu.installedCompilerVersion ?? npu.compilerVersion) }}
              </dd>
            </div>
            <div class="device-fact device-fact--compiler">
              <dt>loaded compiler</dt>
              <dd :title="npu.loadedCompilerSource ?? availabilityReason(npu, 'compilerLoaded') ?? ''">
                {{ npu.loadedCompilerVersion ?? 'not loaded' }}
              </dd>
            </div>
            <div class="device-fact">
              <dt>model compiler (LUSI)</dt>
              <dd :title="npu.modelCompilerSource ?? availabilityReason(npu, 'compilerModel') ?? ''">
                {{ npu.modelCompilerVersion ?? 'not reported by host' }}
              </dd>
            </div>
            <div class="device-fact">
              <dt>driver</dt>
              <dd :title="availabilityReason(npu, 'driver') ?? ''">
                {{ npuFact(npu.driverVersion) }}
              </dd>
            </div>
            <div class="device-fact">
              <dt>firmware</dt>
              <dd :title="availabilityReason(npu, 'firmware') ?? ''">
                {{ npuFact(npu.firmwareVersion) }}
              </dd>
            </div>
            <div class="device-fact">
              <dt>memory capacity</dt>
              <dd :title="npu.memoryCapacitySource ?? availabilityReason(npu, 'memoryCapacity') ?? ''">
                {{ byteFact(npu.memoryCapacityBytes) }}
              </dd>
            </div>
            <div class="device-fact">
              <dt>memory budget</dt>
              <dd :title="npu.memoryBudgetSource ?? availabilityReason(npu, 'memoryBudget') ?? ''">
                {{ budgetLabel(npu) }}
              </dd>
            </div>
            <div class="device-fact">
              <dt>sample</dt>
              <dd class="nai-numbers">
                {{ formatDateTime(npu.sampledAt ?? metrics?.generatedAt ?? null) }}
              </dd>
            </div>
          </dl>
          <p v-if="npu.installedCompilerSource !== null || npu.compilerSource !== null" class="device-fact-source">
            installed compiler source: {{ npu.installedCompilerSource ?? npu.compilerSource }}
          </p>
          <p v-if="npu.loadedCompilerSource !== null" class="device-fact-source">
            loaded compiler source: {{ npu.loadedCompilerSource }}
          </p>
          <p v-if="npu.modelCompilerSource !== null" class="device-fact-source">
            model compiler source: {{ npu.modelCompilerSource }}
          </p>
          <p v-if="npu.runtimeSource !== null" class="device-fact-source">
            runtime source: {{ npu.runtimeSource }}
          </p>

          <ul v-if="npuGaps(npu).length > 0" class="device-gaps" role="status">
            <li v-for="gap in npuGaps(npu)" :key="gap.label">
              <strong>{{ gap.label }}</strong> — {{ gap.reason }}
            </li>
          </ul>
          <p v-if="npu.detail !== null" class="device-detail">{{ npu.detail }}</p>
        </article>
      </section>

      <section v-if="lusi !== null" class="block block--lusi">
        <div class="block-head">
          <h2>lusi engine</h2>
          <span class="panel-meta">{{ lusi.state }} · {{ lusi.source ?? 'no discovery source' }}</span>
          <span class="toolbar-spacer" />
          <span class="panel-meta">sample {{ generatedLabel }}</span>
        </div>
        <article class="device-block device-block--lusi">
          <div class="device-head">
            <span class="device-name">
              {{ lusi.product ?? 'lusi' }} {{ lusi.version ?? '' }}
            </span>
            <span class="device-status" :class="`lusi-state--${lusi.state}`">{{ lusi.state }}</span>
            <span v-if="lusiBaseUrl !== null" class="device-meta mono" :title="lusiBaseUrl">
              {{ lusiBaseUrl }}
            </span>
          </div>
          <p v-if="lusi.reason !== null" class="device-detail">{{ lusi.reason }}</p>
          <div v-if="lusiLanes.length > 0" class="lusi-lanes">
            <article
              v-for="lane in lusiLanes"
              :key="lane.lane"
              class="lusi-lane"
              :class="{
                'lusi-lane--ready': lusiLaneState(lane) === 'ready',
                'lusi-lane--stale': lusiLaneState(lane) === 'stale',
                'lusi-lane--npu': lane.device === 'NPU',
              }"
            >
              <div class="lusi-lane-head">
                <span class="lusi-lane-name">{{ lane.lane }}</span>
                <span class="lusi-lane-state">{{ lusiLaneState(lane) }}</span>
              </div>
              <span class="lusi-lane-model">{{ lane.model ?? 'model not reported' }}</span>
              <span class="lusi-lane-meta">
                {{ lane.device ?? 'device not reported' }}
                <template v-if="lane.backend !== null"> · {{ lane.backend }}</template>
                <template v-else-if="lane.provider !== null"> · {{ lane.provider }}</template>
              </span>
              <span v-if="lane.policy !== null || lane.policyAllowed !== null" class="lusi-lane-meta">
                policy: {{ lane.policy ?? 'default' }}
                <template v-if="lane.policyAllowed === false"> · blocked</template>
                <template v-else-if="lane.policyAllowed === true"> · allowed</template>
                <template v-if="lane.policyReason !== null"> ({{ lane.policyReason }})</template>
              </span>
              <span v-if="lane.detail !== null" class="lusi-lane-detail">{{ lane.detail }}</span>
            </article>
          </div>
          <p v-else-if="lusi.state === 'live'" class="honest-gap">
            LUSI is live but did not publish a capability lane; no model is assumed.
          </p>
          <div v-if="lusiLaneErrors.length > 0" class="lusi-apis">
            <h3>lane errors</h3>
            <ul>
              <li v-for="[laneName, errMsg] in lusiLaneErrors" :key="laneName">
                <code>{{ laneName }}</code>
                <span class="lusi-lane-detail">{{ errMsg }}</span>
              </li>
            </ul>
          </div>
          <dl class="device-facts">
            <div class="device-fact">
              <dt>started</dt>
              <dd>{{ lusi.startedAt ?? 'not reported' }}</dd>
            </div>
            <div class="device-fact">
              <dt>port / API</dt>
              <dd>
                {{ lusi.port ?? 'not reported' }}
                <template v-if="lusi.apiVersion !== null"> · API {{ lusi.apiVersion }}</template>
              </dd>
            </div>
            <div class="device-fact">
              <dt>instance / pid</dt>
              <dd>
                {{ lusi.instanceId ?? 'not reported' }}
                <template v-if="lusi.pid !== null"> · pid {{ lusi.pid }}</template>
              </dd>
            </div>
            <div class="device-fact">
              <dt>{{ lusi.state === 'live' ? 'NPU models' : 'NPU models (published)' }}</dt>
              <dd>{{ lusi.npuModels.length }}</dd>
            </div>
            <div v-if="lusi.policyMode !== null || lusi.policyVersion !== null" class="device-fact">
              <dt>policy</dt>
              <dd>
                {{ lusi.policyMode ?? 'default' }}
                <template v-if="lusi.policyVersion !== null"> · v{{ lusi.policyVersion }}</template>
              </dd>
            </div>
            <div v-if="lusiReadinessSummary !== null" class="device-fact">
              <dt>readiness</dt>
              <dd>{{ lusiReadinessSummary }}</dd>
            </div>
            <div class="device-fact">
              <dt>discovery</dt>
              <dd :title="lusi.discoveryPath ?? ''">{{ lusi.discoveryPath ?? 'not reported' }}</dd>
            </div>
            <div v-if="lusi.contractHash !== null" class="device-fact">
              <dt>contract</dt>
              <dd class="mono" :title="lusi.contractHash">{{ lusi.contractHash.slice(0, 16) }}…</dd>
            </div>
          </dl>

          <div v-if="lusiOrchestrator !== null" class="lusi-apis">
            <h3>
              kelvin orchestrator ({{ lusiOrchestrator.schema }} · {{ lusiOrchestrator.authority ?? 'lusi.host.kelvin' }})
            </h3>
            <ul>
              <li v-for="dev in lusiOrchestrator.physicalDevices" :key="`dev-${dev.id}`">
                <code>{{ dev.id }}</code>
                <span class="panel-meta">
                  {{ dev.name }} · {{ dev.class }} · {{ dev.status }}
                  <template v-if="dev.utilizationPct !== null"> · {{ dev.utilizationPct.toFixed(0) }}%</template>
                </span>
              </li>
              <li v-for="lane in lusiOrchestrator.priorityLanes" :key="`lane-${lane.workload}`">
                <code>{{ lane.workload }}</code>
                <span class="panel-meta">
                  {{ lane.label }} · {{ lane.activeModel ?? 'unassigned' }}
                  @ {{ lane.activeDevice ?? 'standby' }}
                  <template v-if="lane.activeProvider !== null"> ({{ lane.activeProvider }})</template>
                </span>
              </li>
              <li v-for="model in lusiOrchestrator.loadedModels" :key="`model-${model.id}`">
                <code>{{ model.id }}</code>
                <span class="panel-meta">
                  {{ model.residency }} · {{ model.deviceClass ?? 'n/a' }} · {{ model.provider ?? model.runtime ?? 'n/a' }}
                </span>
              </li>
              <li v-for="(ep, idx) in lusiOrchestrator.browserEndpoints" :key="`ep-${ep.client}-${idx}`">
                <code>{{ ep.client }}</code>
                <span class="panel-meta">
                  {{ ep.adapterName ?? ep.adapterLuid ?? 'adapter unknown' }}
                  <template v-if="ep.webgpuActive === true"> · WebGPU active</template>
                </span>
              </li>
            </ul>
          </div>

          <div v-if="lusiApis.length > 0" class="lusi-apis">
            <h3>known apis</h3>
            <ul>
              <li v-for="api in lusiApis" :key="`${api.method} ${api.path}`">
                <code>{{ api.method }} {{ api.path }}</code>
                <span v-if="api.description !== null" class="panel-meta">{{ api.description }}</span>
                <span v-if="api.source !== null" class="panel-meta">· {{ api.source }}</span>
              </li>
            </ul>
          </div>
          <p v-else-if="lusi.state === 'live'" class="honest-gap">
            The gateway did not publish an API path; no endpoint is inferred beyond the
            <code>GET /v1/models</code> liveness probe.
          </p>

          <p v-if="lusi.ollamaCompat !== null" class="device-detail">
            Ollama-compatible API:
            <code>{{ lusi.ollamaCompat.baseUrl ?? 'base URL not reported' }}</code>
            <template v-if="lusi.ollamaCompat.model !== null">
              · model {{ lusi.ollamaCompat.model }}
            </template>
          </p>
        </article>
      </section>

      <CpuObservability :cpu="metrics.cpu" :generated-label="generatedLabel" />

      <section class="block">
        <h2>memory</h2>
        <div v-if="metrics.memory === null" class="honest-gap">
          The host did not report a memory block; byte counts stay unknown.
        </div>
        <div v-else class="card-grid">
          <article class="metric-card">
            <span class="metric-label">used / total</span>
            <span class="metric-value nai-numbers">
              {{ formatBytes(memoryUsedBytes) }} / {{ formatBytes(metrics.memory.totalBytes) }}
            </span>
            <span class="meter" aria-hidden="true">
              <i :style="{ width: percentWidth(ramPct) }" />
            </span>
            <span class="metric-hint nai-numbers">{{ formatPercent(ramPct) }} used</span>
          </article>
          <article class="metric-card">
            <span class="metric-label">available</span>
            <span class="metric-value nai-numbers">{{ formatBytes(metrics.memory.availableBytes) }}</span>
          </article>
        </div>
      </section>

      <section class="block block--chart">
        <div class="block-head">
          <h2>last {{ formatCount(sampleCount) }} sample{{ sampleCount === 1 ? '' : 's' }}</h2>
          <span class="panel-meta">measured utilization and memory, gaps stay gaps</span>
        </div>
        <div class="chart-body">
          <div v-if="chartOption === null" class="chart-state">
            No numeric utilization sample has been measured yet.
          </div>
          <LazyChart
            v-else
            :option="chartOption"
            aria-label="Host CPU and GPU utilization timeseries"
          />
        </div>
      </section>
    </div>
  </section>
</template>

<style scoped>
/* Theme contract: hardware cards consume shared --nai-* Saigon tokens only.
   Do not introduce local colours, spacing scales or typography scales here. */
.host-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--nai-panel-2);
}

.panel-toolbar {
  display: flex;
  align-items: center;
  gap: var(--nai-space-4);
  flex: 0 0 auto;
  min-height: var(--nai-toolbar-h);
  padding: 0 var(--nai-space-4);
  border-bottom: var(--nai-hairline) solid var(--nai-line);
  background: var(--nai-panel);
}

.panel-title {
  color: var(--nai-accent);
  font-size: 9px;
  text-transform: uppercase;
  letter-spacing: 0.8px;
}

.panel-meta {
  color: var(--nai-dim);
  font-size: 9px;
  white-space: nowrap;
}

.source-chip {
  padding: 0 var(--nai-space-3);
  border: var(--nai-hairline) solid var(--nai-line-strong);
  font-size: 9px;
  text-transform: uppercase;
  letter-spacing: 0.5px;
  white-space: nowrap;
}

.toolbar-spacer {
  flex: 1 1 auto;
}

button {
  height: 20px;
  padding: 0 var(--nai-space-4);
  border: var(--nai-hairline) solid var(--nai-line-strong);
  border-radius: 0;
  background: transparent;
  color: var(--nai-muted);
  font-size: 9px;
  letter-spacing: 0.6px;
  text-transform: uppercase;
}

button:hover:not(:disabled) {
  color: var(--nai-accent);
  border-color: var(--nai-accent);
  background: var(--nai-hover);
}

button:disabled {
  opacity: 0.45;
}

.panel-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--nai-space-3);
  flex: 1 1 auto;
  padding: var(--nai-space-5);
  color: var(--nai-muted);
  font-size: var(--nai-font-size-sm);
  text-align: center;
}

.panel-state--error {
  color: var(--nai-bad);
}

.panel-state--unsupported strong {
  color: var(--nai-fg);
  font-weight: 400;
  text-transform: uppercase;
  letter-spacing: 0.6px;
  font-size: 10px;
}

.host-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-x: hidden;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding-bottom: var(--nai-space-5);
  scrollbar-gutter: stable;
}

.block {
  padding: var(--nai-space-4) var(--nai-space-5);
  border-bottom: var(--nai-hairline) solid var(--nai-line);
}

.block--chart {
  display: flex;
  flex-direction: column;
  min-height: 220px;
}

.block h2 {
  margin: 0 0 var(--nai-space-3);
  color: var(--nai-accent);
  font-size: 9px;
  font-weight: 400;
  text-transform: uppercase;
  letter-spacing: 0.8px;
}

.block-head {
  display: flex;
  align-items: baseline;
  gap: var(--nai-space-4);
  margin-bottom: var(--nai-space-3);
}

.block-head h2 {
  margin: 0;
}

.gpu-absent {
  color: var(--nai-muted);
  font-size: 9px;
  text-transform: uppercase;
  letter-spacing: 0.5px;
}

.device-list {
  display: flex;
  flex-direction: column;
  gap: var(--nai-space-3);
}

.device-block {
  min-width: 0;
  padding: var(--nai-space-3) var(--nai-space-4);
  border: var(--nai-hairline) solid var(--nai-line);
  background: var(--nai-panel);
}

.device-block--npu {
  border-left: 2px solid var(--nai-accent);
}

.device-block--lusi {
  border-left: 2px solid var(--nai-module-hive-accent, var(--nai-warn));
}

.lusi-lanes {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
  gap: var(--nai-space-2);
  margin-top: var(--nai-space-3);
}

.lusi-lane {
  display: flex;
  flex-direction: column;
  gap: var(--nai-space-1);
  min-width: 0;
  padding: var(--nai-space-3);
  border: var(--nai-hairline) solid var(--nai-line);
  border-left: 2px solid var(--nai-line-strong);
  background: var(--nai-panel-2);
}

.lusi-lane--ready {
  border-left-color: var(--nai-ok);
}

.lusi-lane--npu {
  border-color: color-mix(in srgb, var(--nai-module-execution-accent, var(--nai-accent)) 45%, var(--nai-line));
}

.lusi-apis {
  margin-top: var(--nai-space-3);
}

.lusi-apis h3 {
  margin: 0 0 var(--nai-space-2);
  color: var(--nai-muted);
  font-size: 9px;
  letter-spacing: 0.8px;
  text-transform: uppercase;
}

.lusi-apis ul {
  display: grid;
  gap: 3px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.lusi-apis li {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--nai-space-2);
}

.lusi-apis code {
  color: var(--nai-accent);
  font-family: var(--nai-font-mono);
  font-size: 10px;
}

.lusi-lane-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--nai-space-2);
}

.lusi-lane-name {
  color: var(--nai-fg);
  font-family: var(--nai-font-mono);
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.4px;
  text-transform: uppercase;
}

.lusi-lane-state {
  color: var(--nai-muted);
  font-family: var(--nai-font-mono);
  font-size: 8px;
  letter-spacing: 0.4px;
  text-transform: uppercase;
}

.lusi-lane--ready .lusi-lane-state {
  color: var(--nai-ok);
}

.lusi-lane--stale .lusi-lane-state {
  color: var(--nai-warn);
}

.lusi-lane-model {
  color: var(--nai-fg-soft);
  font-family: var(--nai-font-mono);
  font-size: 10px;
  overflow-wrap: anywhere;
}

.lusi-lane-meta,
.lusi-lane-detail {
  color: var(--nai-muted);
  font-family: var(--nai-font-mono);
  font-size: 9px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.lusi-lane-detail {
  color: var(--nai-warn);
}

.lusi-state--live {
  border-color: var(--nai-ok);
  color: var(--nai-ok);
}

.lusi-state--unreachable,
.lusi-state--not_running {
  border-color: var(--nai-warn);
  color: var(--nai-warn);
}

.device-head {
  display: flex;
  align-items: baseline;
  gap: var(--nai-space-3);
  min-width: 0;
  margin-bottom: var(--nai-space-2);
}

.device-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  color: var(--nai-fg);
  font-size: var(--nai-font-size-sm);
  white-space: nowrap;
}

.device-ticker {
  display: block;
  width: 100%;
}

.device-meta {
  flex: 0 0 auto;
  color: var(--nai-dim);
  font-size: 9px;
  text-transform: uppercase;
  letter-spacing: 0.5px;
  white-space: nowrap;
}

.device-status {
  padding: 0 var(--nai-space-3);
  border: var(--nai-hairline) solid var(--nai-line-strong);
  color: var(--nai-fg-soft);
  font-size: 9px;
  text-transform: uppercase;
  letter-spacing: 0.5px;
}

.device-detail {
  display: block;
  margin-top: var(--nai-space-2);
  color: var(--nai-muted);
  font-size: 10px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.honest-gap--device {
  margin-top: 0;
}

.device-facts {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
  gap: var(--nai-space-3);
  margin: var(--nai-space-3) 0 0;
  padding-top: var(--nai-space-3);
  border-top: var(--nai-hairline) solid var(--nai-line);
}

.device-fact {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.device-fact dt {
  color: var(--nai-dim);
  font-size: 9px;
  text-transform: uppercase;
  letter-spacing: 0.5px;
}

.device-fact dd {
  margin: 0;
  color: var(--nai-fg-soft);
  font-size: 10px;
  line-height: 1.35;
  overflow-wrap: anywhere;
}

.device-fact--compiler dd {
  color: var(--nai-accent);
  font-weight: 700;
}

.device-fact--missing {
  color: var(--nai-muted);
}

.device-fact-source {
  margin: var(--nai-space-2) 0 0;
  color: var(--nai-dim);
  font-size: 9px;
  line-height: 1.4;
  overflow-wrap: anywhere;
}

.device-gaps {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: var(--nai-space-2) 0 0;
  padding: 0;
  list-style: none;
  color: var(--nai-muted);
  font-size: 10px;
  line-height: 1.45;
}

.device-gaps strong {
  color: var(--nai-fg-soft);
  font-weight: 400;
  text-transform: uppercase;
  letter-spacing: 0.4px;
}

.card-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: var(--nai-space-3);
}

.metric-card {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  padding: var(--nai-space-3) var(--nai-space-4);
  border: var(--nai-hairline) solid var(--nai-line);
  background: var(--nai-panel);
}

.metric-label {
  color: var(--nai-dim);
  font-size: 9px;
  text-transform: uppercase;
  letter-spacing: 0.5px;
}

.metric-value {
  color: var(--nai-fg);
  font-size: 16px;
  font-weight: 700;
  line-height: 1.25;
  overflow: hidden;
  text-overflow: ellipsis;
}

.metric-value--name {
  font-size: var(--nai-font-size-sm);
  font-weight: 400;
  color: var(--nai-fg-soft);
  white-space: nowrap;
}

.metric-hint {
  color: var(--nai-dim);
  font-size: 9px;
}

.meter {
  display: block;
  height: 4px;
  margin-top: 2px;
  background: var(--nai-bar-track);
  overflow: hidden;
}

.meter i {
  display: block;
  height: 100%;
  background: var(--nai-bar-start);
}

.honest-gap {
  margin: 0;
  color: var(--nai-muted);
  font-size: 10px;
  line-height: 1.5;
}

.honest-gap code {
  color: var(--nai-search);
  font-family: inherit;
}

.chart-body {
  position: relative;
  flex: 1 1 auto;
  min-height: 160px;
}

.chart-state {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 100%;
  min-height: 120px;
  color: var(--nai-dim);
  font-size: 9px;
  text-transform: uppercase;
  letter-spacing: 0.5px;
  text-align: center;
}

.tone--ok {
  color: var(--nai-ok);
}

.tone--warn {
  color: var(--nai-warn);
}

.tone--bad {
  color: var(--nai-bad);
}

.tone--muted,
.tone--default {
  color: var(--nai-dim);
}
</style>
