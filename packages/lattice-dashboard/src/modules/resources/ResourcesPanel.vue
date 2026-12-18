<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import {
  HostMetricsStore,
  buildResourceBarChartOption,
  buildResourceTimelineChartOption,
  memoryUsedPercent,
  type HostResourceConsumer,
  type ResourceBarMetric,
} from '../../host/host-metrics';
import { formatBytes, formatClock } from '../../ui/format';
import LazyChart from '../../ui/LazyChart.vue';

const store = new HostMetricsStore();
const barMetric = ref<ResourceBarMetric>('cpu');

onMounted(() => store.start());
onBeforeUnmount(() => store.dispose());

const metrics = computed(() => store.metrics.value);
const resources = computed(() => metrics.value?.resources ?? null);
const power = computed(() => metrics.value?.power ?? null);
const loading = computed(() => store.loading.value && metrics.value === null);
const error = computed(() => store.error.value);

const cpuPct = computed(() => metrics.value?.cpu?.utilizationPct ?? null);
const memoryPct = computed(() => memoryUsedPercent(metrics.value?.memory ?? null));
const memoryUsedBytes = computed(() => {
  const m = metrics.value?.memory;
  if (!m || m.totalBytes === null || m.availableBytes === null) return null;
  return Math.max(0, m.totalBytes - m.availableBytes);
});
const memoryTotalBytes = computed(() => metrics.value?.memory?.totalBytes ?? null);
const gpuPct = computed(() => metrics.value?.gpu?.utilizationPct ?? null);
const gpuName = computed(() => metrics.value?.gpu?.name ?? null);

const powerLabel = computed(() => {
  const p = power.value;
  if (!p) return 'Wall power (AC)';
  if (p.batterySaver) {
    return p.batteryPct !== null
      ? `Battery Saver (${p.batteryPct}%)`
      : 'Battery Saver';
  }
  if (p.onBattery) {
    return p.batteryPct !== null ? `On battery (${p.batteryPct}%)` : 'On battery';
  }
  if (p.charging && p.batteryPct !== null) return `Charging (${p.batteryPct}%)`;
  return 'Wall power (AC)';
});

const cadenceLabel = computed(() => {
  const mode = power.value?.mode ?? 'ac';
  if (mode === 'battery-saver') return '15s eco';
  if (mode === 'battery') return '10s eco';
  return '3s live';
});

const powerTone = computed<'ok' | 'warn' | 'muted'>(() => {
  const p = power.value;
  if (!p) return 'muted';
  if (p.batterySaver) return 'warn';
  if (p.onBattery) return 'warn';
  return 'ok';
});

const headline = computed(() => {
  if (resources.value?.headline) return resources.value.headline;
  if (loading.value) return 'Checking workstation activity...';
  return 'Workstation resource overview';
});

const plainEnglish = computed(() => {
  if (resources.value?.plainEnglish) return resources.value.plainEnglish;
  if (loading.value) return 'Collecting CPU, memory, GPU, and power readings from this workstation.';
  if (error.value) return error.value;
  return 'Waiting for resource measurements.';
});

const topConsumers = computed<readonly HostResourceConsumer[]>(() => {
  const list = resources.value?.topProcesses ?? [];
  return [...list].sort((a, b) =>
    barMetric.value === 'memory'
      ? b.memoryBytes - a.memoryBytes
      : b.cpuPct - a.cpuPct || b.memoryBytes - a.memoryBytes,
  );
});

const barOption = computed(() =>
  buildResourceBarChartOption(resources.value?.topProcesses ?? [], barMetric.value),
);

const timelineOption = computed(() =>
  buildResourceTimelineChartOption(store.history.value),
);

const updatedLabel = computed(() => {
  const at = metrics.value?.generatedAt ?? store.lastFetchedAt.value;
  return at === null ? 'waiting' : formatClock(at);
});

function formatCpu(pct: number): string {
  return `${pct.toFixed(1)}%`;
}

function formatMemShare(pct: number | null): string {
  return pct === null ? '-' : `${pct.toFixed(1)}%`;
}
</script>

<template>
  <section class="panel resources-panel" aria-label="Workstation Resources">
    <div class="panel-scroll">
      <div class="toolbar">
        <span class="pill" :data-tone="powerTone">{{ powerLabel }}</span>
        <span class="panel-meta">polling {{ cadenceLabel }}</span>
        <span class="toolbar-spacer" />
        <span class="panel-meta">updated {{ updatedLabel }}</span>
        <button class="btn" type="button" :disabled="store.loading.value" @click="store.refresh()">
          Refresh
        </button>
      </div>

      <article class="advisor-card">
        <h2 class="advisor-headline">{{ headline }}</h2>
        <p class="advisor-copy">{{ plainEnglish }}</p>
      </article>

      <div class="kpi-strip">
        <div class="kpi-tile">
          <span class="kpi-label">Processor</span>
          <span class="kpi-value nai-numbers">
            {{ cpuPct === null ? '—' : `${cpuPct.toFixed(0)}%` }}
          </span>
          <span v-if="resources !== null" class="kpi-sub nai-numbers">
            {{ resources.totalProcessCount }} active processes
          </span>
        </div>

        <div class="kpi-tile">
          <span class="kpi-label">Memory</span>
          <span class="kpi-value nai-numbers">
            {{ memoryPct === null ? '—' : `${memoryPct.toFixed(0)}%` }}
          </span>
          <span v-if="memoryUsedBytes !== null && memoryTotalBytes !== null" class="kpi-sub nai-numbers">
            {{ formatBytes(memoryUsedBytes) }} / {{ formatBytes(memoryTotalBytes) }}
          </span>
        </div>

        <div class="kpi-tile">
          <span class="kpi-label">Graphics</span>
          <span class="kpi-value nai-numbers">
            {{ gpuPct === null ? '—' : `${gpuPct.toFixed(0)}%` }}
          </span>
          <span class="kpi-sub">{{ gpuName ?? 'No discrete GPU reported' }}</span>
        </div>
      </div>

      <div class="charts-grid">
        <section class="chart-card">
          <div class="chart-head">
            <h3 class="chart-title">Top resource consumers</h3>
            <div class="seg" role="group" aria-label="Bar graph metric">
              <button
                type="button"
                class="seg-btn"
                :data-active="barMetric === 'cpu'"
                @click="barMetric = 'cpu'"
              >
                CPU %
              </button>
              <button
                type="button"
                class="seg-btn"
                :data-active="barMetric === 'memory'"
                @click="barMetric = 'memory'"
              >
                Memory (GB)
              </button>
            </div>
          </div>
          <div class="chart-frame">
            <LazyChart
              v-if="barOption !== null"
              :option="barOption"
              :aria-label="`Top workstation consumers by ${barMetric}`"
            />
            <div v-else class="empty-inline">
              {{ resources?.reason ?? 'Waiting for per-app activity...' }}
            </div>
          </div>
        </section>

        <section class="chart-card">
          <div class="chart-head">
            <h3 class="chart-title">Resource usage over time</h3>
          </div>
          <div class="chart-frame">
            <LazyChart
              v-if="timelineOption !== null"
              :option="timelineOption"
              aria-label="CPU, memory, and GPU timeline chart"
            />
            <div v-else class="empty-inline">Collecting timeline samples...</div>
          </div>
        </section>
      </div>

      <section class="table-card" aria-label="Top apps and processes">
        <div class="chart-head">
          <h3 class="chart-title">What is running</h3>
          <span v-if="resources !== null && resources.sampleDurationMs !== null" class="panel-meta nai-numbers">
            {{ resources.topProcesses.length }} app groups
          </span>
        </div>
        <div v-if="topConsumers.length > 0" class="table-wrap">
          <table class="proc-table">
            <thead>
              <tr>
                <th>App / Process</th>
                <th>Role</th>
                <th class="num">Instances</th>
                <th class="num">CPU</th>
                <th class="num">Memory</th>
                <th class="num">RAM Share</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="item in topConsumers" :key="item.exe">
                <td>
                  <span class="proc-label">{{ item.label }}</span>
                  <span class="proc-exe">{{ item.exe }}</span>
                </td>
                <td><span class="role-tag">{{ item.category }}</span></td>
                <td class="num nai-numbers">{{ item.processCount }}</td>
                <td class="num nai-numbers">{{ formatCpu(item.cpuPct) }}</td>
                <td class="num nai-numbers">{{ formatBytes(item.memoryBytes) }}</td>
                <td class="num nai-numbers">{{ formatMemShare(item.memoryPct) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="empty-inline">
          {{ resources?.reason ?? 'No process breakdown available yet.' }}
        </div>
      </section>
    </div>
  </section>
</template>

<style scoped>
.resources-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

.panel-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 10px 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.toolbar-spacer {
  flex: 1 1 auto;
}

.pill {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--border-subtle, #2a3533);
  background: var(--surface-elevated, rgba(255, 255, 255, 0.04));
  color: var(--text-primary, #e7efed);
}

.pill[data-tone='ok'] {
  border-color: rgba(63, 185, 132, 0.4);
  color: #6ee7b7;
}

.pill[data-tone='warn'] {
  border-color: rgba(245, 158, 11, 0.45);
  color: #fbbf24;
}

.panel-meta {
  font-size: 11px;
  color: var(--text-muted, #8fa39f);
}

.btn {
  font-size: 11px;
  padding: 3px 10px;
  border-radius: 4px;
  border: 1px solid var(--border-subtle, #2a3533);
  background: transparent;
  color: var(--text-primary, #e7efed);
  cursor: pointer;
}

.btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.advisor-card {
  padding: 12px 14px;
  border-radius: 6px;
  border: 1px solid var(--border-subtle, #263331);
  background: var(--surface-elevated, rgba(255, 255, 255, 0.03));
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.advisor-headline {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary, #eef5f3);
}

.advisor-copy {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--text-secondary, #b8c9c4);
}

.kpi-strip {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: 8px;
}

.kpi-tile {
  padding: 9px 11px;
  border-radius: 6px;
  border: 1px solid var(--border-subtle, #263331);
  background: var(--surface-card, rgba(255, 255, 255, 0.02));
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.kpi-label {
  font-size: 11px;
  color: var(--text-muted, #8fa39f);
}

.kpi-value {
  font-size: 18px;
  font-weight: 600;
  color: var(--text-primary, #eef5f3);
}

.kpi-sub {
  font-size: 11px;
  color: var(--text-muted, #8fa39f);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.charts-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(290px, 1fr));
  gap: 10px;
}

.chart-card,
.table-card {
  padding: 10px 12px;
  border-radius: 6px;
  border: 1px solid var(--border-subtle, #263331);
  background: var(--surface-card, rgba(255, 255, 255, 0.02));
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.chart-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.chart-title {
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary, #e7efed);
}

.seg {
  display: inline-flex;
  border: 1px solid var(--border-subtle, #2a3533);
  border-radius: 4px;
  overflow: hidden;
}

.seg-btn {
  border: 0;
  background: transparent;
  color: var(--text-muted, #8fa39f);
  font-size: 11px;
  padding: 2px 8px;
  cursor: pointer;
}

.seg-btn[data-active='true'] {
  background: rgba(94, 234, 212, 0.14);
  color: var(--text-primary, #eef5f3);
}

.chart-frame {
  height: 210px;
  min-height: 180px;
}

.empty-inline {
  height: 100%;
  min-height: 60px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  color: var(--text-muted, #8fa39f);
}

.table-wrap {
  overflow-x: auto;
}

.proc-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}

.proc-table th,
.proc-table td {
  padding: 5px 8px;
  border-bottom: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.06));
  text-align: left;
  white-space: nowrap;
}

.proc-table th {
  font-size: 11px;
  font-weight: 500;
  color: var(--text-muted, #8fa39f);
}

.proc-table th.num,
.proc-table td.num {
  text-align: right;
}

.proc-label {
  color: var(--text-primary, #eef5f3);
  font-weight: 500;
  margin-right: 6px;
}

.proc-exe {
  font-size: 11px;
  color: var(--text-muted, #7f9490);
}

.role-tag {
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 4px;
  background: rgba(255, 255, 255, 0.05);
  color: var(--text-secondary, #b8c9c4);
}
</style>
