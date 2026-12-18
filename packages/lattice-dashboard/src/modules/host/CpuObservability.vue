<script setup lang="ts">
import { computed } from 'vue';
import type { HostCpuCore, HostCpuMetrics } from '../../host/host-cpu';

const props = defineProps<{
  cpu: HostCpuMetrics | null;
  generatedLabel?: string;
}>();

const topology = computed(() => props.cpu?.topology ?? null);
const identity = computed(() => props.cpu?.identity ?? null);
const isa = computed(() => props.cpu?.isa ?? null);
const counters = computed(() => props.cpu?.counters ?? null);
const matrix = computed(() => props.cpu?.matrix ?? null);
const opportunities = computed(() => props.cpu?.opportunities ?? null);
const processes = computed(() => props.cpu?.processes ?? null);

const identityLine = computed(() => {
  const parts: string[] = [];
  if (identity.value?.architecture !== null && identity.value?.architecture !== undefined) {
    parts.push(identity.value.architecture);
  }
  if (identity.value?.family !== null && identity.value?.family !== undefined) {
    parts.push(`family ${identity.value.family}`);
  }
  if (identity.value?.model !== null && identity.value?.model !== undefined) {
    parts.push(`model ${identity.value.model}`);
  }
  if (identity.value?.stepping !== null && identity.value?.stepping !== undefined) {
    parts.push(`stepping ${identity.value.stepping}`);
  }
  if (identity.value?.microcodeRevision !== null && identity.value?.microcodeRevision !== undefined) {
    parts.push(`microcode ${identity.value.microcodeRevision}`);
  }
  if (identity.value?.baseFrequencyMhz !== null && identity.value?.baseFrequencyMhz !== undefined) {
    parts.push(`base ${formatMhz(identity.value.baseFrequencyMhz)}`);
  }
  return parts.join(' · ') || 'identity not exposed by host';
});

const classSections = computed(() => {
  const classes = topology.value?.classes ?? [];
  return classes
    .map((entry) => ({
      ...entry,
      cores: (topology.value?.cores ?? [])
        .filter((core) => core.class === entry.id)
        .sort(
          (left, right) =>
            (left.logicalProcessor ?? left.index) - (right.logicalProcessor ?? right.index),
        ),
    }))
    .filter((entry) => entry.cores.length > 0);
});

const cacheSummary = computed(() => {
  const caches = topology.value?.caches ?? [];
  if (caches.length === 0) return 'cache topology unavailable';
  const grouped = new Map<string, number>();
  for (const cache of caches) {
    if (cache.level === null || cache.sizeBytes === null) continue;
    const key = `L${cache.level}${cache.type === 'unified' ? '' : ` ${cache.type}`}`;
    grouped.set(key, (grouped.get(key) ?? 0) + cache.sizeBytes);
  }
  if (grouped.size === 0) return 'cache sizes unavailable';
  return [...grouped.entries()].map(([label, bytes]) => `${label} ${formatBytes(bytes)}`).join(' · ');
});

const matrixBuckets = computed(() => matrix.value?.buckets ?? []);
const opportunityItems = computed(() => opportunities.value?.items ?? []);

function formatPercent(value: number | null): string {
  return value === null ? '—' : `${Math.round(value)}%`;
}

function percentWidth(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '0%';
  return `${Math.max(0, Math.min(100, value))}%`;
}

function formatMhz(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return value >= 1000 ? `${(value / 1000).toFixed(2)} GHz` : `${Math.round(value)} MHz`;
}

function formatBytes(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(0)} KB`;
  return `${value} B`;
}

function formatMs(value: number | null): string {
  return value === null ? '—' : `${value.toFixed(1)} ms`;
}

function formatNumber(value: number | null): string {
  return value === null ? '—' : Math.round(value).toLocaleString();
}

function coreName(core: HostCpuCore, position: number): string {
  if (core.class === 'p') return `P${position}`;
  if (core.class === 'e') return `E${position}`;
  return `C${core.index}`;
}

function stateClass(value: { state: string } | null | undefined): string {
  return `state--${value?.state ?? 'unknown'}`;
}

function stateLabel(value: { state: string } | null | undefined): string {
  return value?.state ?? 'unknown';
}

function featureMark(value: boolean | null): string {
  if (value === true) return 'yes';
  if (value === false) return 'no';
  return '—';
}

function featureClass(value: boolean | null): string {
  if (value === true) return 'feature--yes';
  if (value === false) return 'feature--no';
  return 'feature--unknown';
}

function matrixShare(bucket: { sharePct: number | null }): string {
  return bucket.sharePct === null ? '—' : `${bucket.sharePct.toFixed(1)}%`;
}

function matrixOps(bucket: { operator: string | null; m: number | null; n: number | null; k: number | null }): string {
  if (bucket.m === null || bucket.n === null || bucket.k === null) return bucket.operator ?? '—';
  return `${bucket.operator ?? 'matmul'} ${bucket.m}×${bucket.n}×${bucket.k}`;
}
</script>

<template>
  <section v-if="cpu === null" class="cpu-block">
    <h2>cpu observability</h2>
    <div class="honest-gap">
      This host did not return CPU observability data. No core counts, ISA flags or counters
      are synthesized.
    </div>
  </section>

  <section v-else class="cpu-block" aria-label="CPU topology, ISA and inference observability">
    <header class="cpu-head">
      <div class="cpu-title">
        <span class="eyebrow">CPU · {{ identity?.vendor ?? 'vendor unavailable' }}</span>
        <h2>{{ identity?.name ?? 'CPU' }}</h2>
        <p class="identity-line">{{ identityLine }}</p>
        <p v-if="generatedLabel" class="identity-line">sample {{ generatedLabel }}</p>
      </div>
      <article class="cpu-total">
        <span class="card-label">utilization</span>
        <strong class="cpu-total-value nai-numbers">{{ formatPercent(cpu.utilizationPct) }}</strong>
        <span class="meter" aria-hidden="true">
          <i :style="{ width: percentWidth(cpu.utilizationPct) }" />
        </span>
        <span class="card-hint">
          {{ stateLabel(cpu.counters) }} · {{ formatMs(counters?.sampleDurationMs ?? null) }} sampler
        </span>
      </article>
    </header>

    <section v-if="topology === null" class="honest-gap">
      Topology is unavailable on this host. Per-core and P/E measurements stay unknown.
    </section>

    <template v-else>
      <div class="summary-grid">
        <article class="summary-card">
          <span class="card-label">physical / logical</span>
          <strong>{{ topology.physicalCores ?? '—' }} / {{ topology.logicalProcessors ?? '—' }}</strong>
          <span class="card-hint">{{ topology.hybrid ? 'hybrid topology' : 'homogeneous topology' }}</span>
        </article>
        <article class="summary-card">
          <span class="card-label">groups / numa</span>
          <strong>{{ topology.processorGroups ?? '—' }} / {{ topology.numaNodes ?? '—' }}</strong>
          <span class="card-hint">Windows processor groups and NUMA nodes</span>
        </article>
        <article class="summary-card">
          <span class="card-label">core classes</span>
          <strong class="summary-inline">
            <span
              v-for="entry in topology.classes"
              :key="entry.id"
              class="class-pill"
              :class="`class-pill--${entry.id}`"
            >
              {{ entry.label }} {{ entry.physicalCores ?? '—' }}
            </span>
          </strong>
          <span class="card-hint">P/E classification from CPUID leaf 0x1A</span>
        </article>
        <article class="summary-card">
          <span class="card-label">cache</span>
          <strong class="summary-cache">{{ cacheSummary }}</strong>
          <span class="card-hint">GetLogicalProcessorInformationEx cache relationships</span>
        </article>
      </div>

      <section
        v-for="entry in classSections"
        :key="entry.id"
        class="core-section"
        :class="`core-section--${entry.id}`"
      >
        <header class="section-head">
          <h3>
            <span class="class-dot" :class="`class-dot--${entry.id}`" aria-hidden="true" />
            {{ entry.label }} cores
            <span class="section-count">{{ entry.physicalCores ?? entry.cores.length }}</span>
          </h3>
          <span class="section-meta">
            {{ formatPercent(entry.utilizationPct) }} · {{ formatMhz(entry.frequencyMhz) }}
          </span>
        </header>
        <div class="core-grid">
          <article
            v-for="(core, coreIndex) in entry.cores"
            :key="`${entry.id}-${core.index}`"
            class="core-card"
            :class="`core-card--${entry.id}`"
            :title="`Logical ${core.logicalProcessor ?? '—'} · utility ${formatPercent(core.utilityPct)} · limit ${formatNumber(core.performanceLimitFlags)}`"
          >
            <div class="core-head">
              <span class="core-name">{{ coreName(core, coreIndex) }}</span>
              <span class="core-freq nai-numbers">{{ formatMhz(core.frequencyMhz) }}</span>
            </div>
            <div class="core-meter" aria-hidden="true">
              <i
                :class="`core-meter__fill--${entry.id}`"
                :style="{ width: percentWidth(core.utilizationPct) }"
              />
            </div>
            <div class="core-foot">
              <span class="nai-numbers">{{ formatPercent(core.utilizationPct) }}</span>
              <span v-if="core.parked === true" class="core-flag">PARKED</span>
              <span
                v-else-if="core.maxFrequencyPct !== null && core.maxFrequencyPct < 90"
                class="core-flag core-flag--warn"
              >
                CAP
              </span>
              <span v-else-if="core.utilityPct !== null && core.utilityPct > 105" class="core-flag core-flag--turbo">
                TURBO
              </span>
            </div>
          </article>
        </div>
      </section>

      <section class="sub-block">
        <header class="section-head">
          <h3>Instruction set intelligence</h3>
          <span class="section-meta">CPUID + XGETBV · capability is not execution</span>
        </header>
        <div class="table-wrap">
          <table class="data-table isa-table">
            <thead>
              <tr>
                <th scope="col">ISA</th>
                <th scope="col">hardware</th>
                <th scope="col">OS enabled</th>
                <th scope="col">runtime selected</th>
                <th scope="col">executed</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="entry in isa?.entries ?? []" :key="entry.id">
                <th scope="row">{{ entry.label }}</th>
                <td :class="featureClass(entry.hardware)">{{ featureMark(entry.hardware) }}</td>
                <td :class="featureClass(entry.osEnabled)">{{ featureMark(entry.osEnabled) }}</td>
                <td class="not-measured">{{ entry.runtimeSelected ?? 'not measured' }}</td>
                <td class="not-measured">
                  {{ entry.runtimeExecuted === null ? 'not measured' : formatNumber(entry.runtimeExecuted) }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-for="note in isa?.notes ?? []" :key="note" class="section-note">{{ note }}</p>
      </section>

      <section class="sub-block">
        <header class="section-head">
          <h3>Hardware counters</h3>
          <span class="section-meta">
            {{ stateLabel(counters) }} · {{ counters?.source ?? 'source unavailable' }}
          </span>
        </header>
        <div class="counter-grid">
          <article class="summary-card">
            <span class="card-label">scheduler context switches</span>
            <strong>{{ formatNumber(counters?.scheduler.contextSwitchesPerSec ?? null) }}<small>/s</small></strong>
            <span class="card-hint">PDH System\\Context Switches/sec</span>
          </article>
          <article class="summary-card">
            <span class="card-label">processor queue</span>
            <strong>{{ formatNumber(counters?.scheduler.processorQueueLength ?? null) }}</strong>
            <span class="card-hint">PDH System\\Processor Queue Length</span>
          </article>
          <article class="summary-card">
            <span class="card-label">per-core samples</span>
            <strong>{{ formatMs(counters?.sampleDurationMs ?? null) }}</strong>
            <span class="card-hint">sampler cost with profiling disabled</span>
          </article>
          <article class="summary-card" :class="stateClass(counters?.pmu)">
            <span class="card-label">Intel PMU / retired instructions</span>
            <strong class="state-line">{{ stateLabel(counters?.pmu) }}</strong>
            <span class="card-hint">{{ counters?.pmu.reason ?? 'PMU status unavailable' }}</span>
          </article>
        </div>
        <p class="section-note">
          PDH exposes scheduler and frequency counters, not instruction-retirement or IPC counters.
          Hardware PMU evidence remains unavailable; VBS/Hyper-V were not modified.
        </p>
      </section>

      <section class="sub-block">
        <header class="section-head">
          <h3>Matrix execution buckets</h3>
          <span class="section-meta">
            {{ matrix?.contract ?? 'contract unavailable' }} · {{ stateLabel(matrix) }}
          </span>
        </header>
        <div v-if="matrixBuckets.length === 0" class="honest-gap">
          {{ matrix?.reason ?? 'No matrix telemetry producer is connected.' }}
        </div>
        <div v-else class="table-wrap">
          <table class="data-table matrix-table">
            <thead>
              <tr>
                <th scope="col">bucket</th>
                <th scope="col">share</th>
                <th scope="col">time</th>
                <th scope="col">kernel / ISA</th>
                <th scope="col">fallback</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="bucket in matrixBuckets" :key="bucket.key">
                <th scope="row">
                  <span class="matrix-op">{{ matrixOps(bucket) }}</span>
                  <span class="matrix-model">{{ bucket.model ?? bucket.runtime ?? 'unknown model' }}</span>
                </th>
                <td class="nai-numbers">{{ matrixShare(bucket) }}</td>
                <td class="nai-numbers">{{ formatMs(bucket.durationMs) }}</td>
                <td>{{ bucket.kernel ?? '—' }}<span v-if="bucket.isa" class="matrix-isa"> · {{ bucket.isa }}</span></td>
                <td>{{ bucket.fallbackReason ?? '—' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="sub-block">
        <header class="section-head">
          <h3>Optimization opportunities</h3>
          <span class="section-meta">{{ stateLabel(opportunities) }} · ranked by end-to-end impact</span>
        </header>
        <div v-if="opportunityItems.length === 0" class="honest-gap">
          {{ opportunities?.reason ?? 'No evidence-backed opportunity in this sampling window.' }}
        </div>
        <div v-else class="opportunity-list">
          <article
            v-for="entry in opportunityItems"
            :key="entry.id"
            class="opportunity-card"
            :class="`opportunity--${entry.classification}`"
          >
            <header>
              <span class="opportunity-badge">{{ entry.classification }}</span>
              <h4>{{ entry.title }}</h4>
            </header>
            <p v-if="entry.evidence" class="opportunity-evidence">{{ entry.evidence }}</p>
            <p v-if="entry.impact" class="opportunity-impact">{{ entry.impact }}</p>
            <span v-if="entry.source" class="opportunity-source">{{ entry.source }}</span>
          </article>
        </div>
      </section>

      <section class="sub-block sub-block--gap">
        <header class="section-head">
          <h3>Process and thread residency</h3>
          <span class="section-meta">{{ stateLabel(processes) }}</span>
        </header>
        <p class="section-note">
          {{ processes?.reason ?? 'Per-process and per-thread P/E residency is not exposed by this host.' }}
        </p>
      </section>
    </template>
  </section>
</template>

<style scoped>
.cpu-block {
  display: flex;
  flex-direction: column;
  gap: var(--nai-space-4);
  padding: var(--nai-space-4);
  border: 1px solid var(--nai-line);
  background: var(--nai-panel);
}

.cpu-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--nai-space-4);
}

.cpu-title {
  min-width: 0;
  flex: 1 1 320px;
}

.eyebrow {
  color: var(--nai-muted);
  font-family: var(--nai-font-mono);
  font-size: 9px;
  letter-spacing: 0.7px;
  text-transform: uppercase;
}

h2 {
  margin: var(--nai-space-1) 0 0;
  color: var(--nai-fg);
  font-family: var(--nai-font-mono);
  font-size: 18px;
  font-weight: 600;
  overflow-wrap: anywhere;
}

.identity-line {
  margin: var(--nai-space-1) 0 0;
  color: var(--nai-muted);
  font-family: var(--nai-font-mono);
  font-size: 10px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.cpu-total {
  display: flex;
  flex-direction: column;
  gap: var(--nai-space-1);
  min-width: 180px;
  padding: var(--nai-space-3);
  border: 1px solid var(--nai-line);
  background: var(--nai-panel-2);
}

.cpu-total-value {
  color: var(--nai-fg);
  font-family: var(--nai-font-mono);
  font-size: 24px;
  line-height: 1;
}

.card-label {
  color: var(--nai-muted);
  font-family: var(--nai-font-mono);
  font-size: 9px;
  letter-spacing: 0.5px;
  text-transform: uppercase;
}

.card-hint {
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
  font-size: 9px;
  line-height: 1.4;
  overflow-wrap: anywhere;
}

.meter {
  display: block;
  width: 100%;
  height: 5px;
  background: var(--nai-line);
  overflow: hidden;
}

.meter i {
  display: block;
  height: 100%;
  background: var(--nai-accent);
}

.summary-grid,
.counter-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: var(--nai-space-2);
}

.summary-card {
  display: flex;
  flex-direction: column;
  gap: var(--nai-space-1);
  min-width: 0;
  padding: var(--nai-space-3);
  border: 1px solid var(--nai-line);
  background: var(--nai-panel-2);
}

.summary-card strong {
  color: var(--nai-fg);
  font-family: var(--nai-font-mono);
  font-size: 14px;
  font-weight: 600;
  overflow-wrap: anywhere;
}

.summary-inline {
  display: flex;
  flex-wrap: wrap;
  gap: var(--nai-space-1);
}

.summary-cache {
  font-size: 11px !important;
  line-height: 1.5;
}

.class-pill,
.opportunity-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 6px;
  border: 1px solid var(--nai-line);
  color: var(--nai-muted);
  font-family: var(--nai-font-mono);
  font-size: 9px;
  letter-spacing: 0.3px;
  text-transform: uppercase;
}

.class-pill--p {
  border-color: color-mix(in srgb, var(--cpu-p) 60%, transparent);
  color: var(--cpu-p);
}

.class-pill--e {
  border-color: color-mix(in srgb, var(--cpu-e) 60%, transparent);
  color: var(--cpu-e);
}

.core-section {
  --class-color: var(--nai-muted);
  display: flex;
  flex-direction: column;
  gap: var(--nai-space-2);
  padding-top: var(--nai-space-3);
  border-top: 1px solid var(--nai-line);
}

.core-section--p {
  --class-color: var(--cpu-p);
}

.core-section--e {
  --class-color: var(--cpu-e);
}

.section-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--nai-space-2);
}

.section-head h3 {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--nai-space-2);
  margin: 0;
  color: var(--nai-fg);
  font-family: var(--nai-font-mono);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.4px;
  text-transform: uppercase;
}

.section-count {
  color: var(--class-color);
}

.section-meta {
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
  font-size: 9px;
  letter-spacing: 0.3px;
}

.class-dot {
  width: 6px;
  height: 6px;
  background: var(--nai-muted);
}

.class-dot--p {
  background: var(--cpu-p);
}

.class-dot--e {
  background: var(--cpu-e);
}

.core-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(86px, 1fr));
  gap: var(--nai-space-2);
}

.core-card {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  padding: 7px 8px;
  border: 1px solid var(--nai-line);
  border-left: 2px solid var(--class-color);
  background: var(--nai-panel-2);
}

.core-head,
.core-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
}

.core-name {
  color: var(--class-color);
  font-family: var(--nai-font-mono);
  font-size: 10px;
  font-weight: 700;
}

.core-freq {
  color: var(--nai-muted);
  font-family: var(--nai-font-mono);
  font-size: 9px;
  white-space: nowrap;
}

.core-meter {
  height: 4px;
  background: var(--nai-line);
  overflow: hidden;
}

.core-meter i {
  display: block;
  height: 100%;
  background: var(--class-color);
}

.core-foot {
  color: var(--nai-muted);
  font-family: var(--nai-font-mono);
  font-size: 9px;
}

.core-flag {
  color: var(--nai-dim);
  font-size: 8px;
  letter-spacing: 0.3px;
}

.core-flag--warn {
  color: var(--nai-warn);
}

.core-flag--turbo {
  color: var(--cpu-p);
}

.sub-block {
  display: flex;
  flex-direction: column;
  gap: var(--nai-space-2);
  padding-top: var(--nai-space-3);
  border-top: 1px solid var(--nai-line);
}

.sub-block--gap {
  border-top-style: dashed;
}

.table-wrap {
  max-width: 100%;
  overflow-x: auto;
}

.data-table {
  width: 100%;
  border-collapse: collapse;
  font-family: var(--nai-font-mono);
  font-size: 10px;
}

.data-table th,
.data-table td {
  padding: 5px 7px;
  border-bottom: 1px solid var(--nai-line);
  text-align: left;
  vertical-align: top;
  overflow-wrap: anywhere;
}

.data-table thead th {
  color: var(--nai-dim);
  font-size: 8px;
  font-weight: 500;
  letter-spacing: 0.4px;
  text-transform: uppercase;
}

.data-table tbody th {
  color: var(--nai-fg);
  font-weight: 500;
}

.data-table tbody tr:hover {
  background: var(--nai-hover);
}

.feature--yes {
  color: var(--cpu-p);
}

.feature--no {
  color: var(--nai-dim);
}

.feature--unknown,
.not-measured {
  color: var(--nai-muted);
  font-style: italic;
}

.matrix-op {
  display: block;
  color: var(--nai-fg);
}

.matrix-model,
.matrix-isa {
  color: var(--nai-muted);
  font-size: 9px;
}

.section-note {
  margin: 0;
  color: var(--nai-muted);
  font-family: var(--nai-font-mono);
  font-size: 9px;
  line-height: 1.6;
}

.honest-gap {
  padding: var(--nai-space-3);
  border: 1px dashed var(--nai-line);
  color: var(--nai-muted);
  font-family: var(--nai-font-mono);
  font-size: 10px;
  line-height: 1.6;
}

.state-line {
  color: var(--nai-warn);
  text-transform: uppercase;
}

.state--unavailable .card-label,
.state--unavailable .state-line {
  color: var(--nai-warn);
}

.opportunity-list {
  display: flex;
  flex-direction: column;
  gap: var(--nai-space-2);
}

.opportunity-card {
  padding: var(--nai-space-3);
  border: 1px solid var(--cpu-gold);
  border-left: 3px solid var(--cpu-gold);
  background: color-mix(in srgb, var(--cpu-gold) 7%, var(--nai-panel-2));
}

.opportunity-card header {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: var(--nai-space-2);
}

.opportunity-badge {
  border-color: var(--cpu-gold);
  color: var(--cpu-gold);
  font-size: 8px;
}

.opportunity-card h4 {
  margin: 0;
  color: var(--nai-fg);
  font-family: var(--nai-font-mono);
  font-size: 11px;
  font-weight: 600;
}

.opportunity-evidence,
.opportunity-impact {
  margin: var(--nai-space-2) 0 0;
  color: var(--nai-muted);
  font-size: 10px;
  line-height: 1.6;
}

.opportunity-impact {
  color: var(--nai-fg);
}

.opportunity-source {
  display: block;
  margin-top: var(--nai-space-2);
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
  font-size: 8px;
}

.cpu-block {
  --cpu-p: var(--nai-module-agentic-accent, var(--nai-accent));
  --cpu-e: var(--nai-module-execution-accent, #b950c1);
  --cpu-gold: var(--nai-module-hive-accent, var(--nai-warn));
}

@media (max-width: 900px) {
  .cpu-head {
    flex-direction: column;
  }

  .cpu-total {
    width: 100%;
  }
}
</style>
