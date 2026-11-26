<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref } from 'vue';
import { APP_CONTEXT_KEY } from '../../app-context';
import type { InteropJournalEntry } from '../../interop/journal';

defineProps<{ instanceId?: string }>();

const context = inject(APP_CONTEXT_KEY);
if (context === undefined) throw new Error('interop inspector context is missing');

const FILTERS = ['all', 'context', 'intent', 'app', 'failed'] as const;
type InspectorFilter = (typeof FILTERS)[number];

const journal = context.interopJournal ?? null;
const evidence = context.interopEvidence ?? null;
const evidenceStatus = computed(() => evidence?.status.value ?? null);
const entries = ref<InteropJournalEntry[]>([]);
const selectedId = ref<string | null>(null);
const filter = ref<InspectorFilter>('all');
let unsubscribe: (() => void) | null = null;

const filtered = computed(() => {
  const list = entries.value.filter((entry) => {
    if (filter.value === 'all') return true;
    if (filter.value === 'context') return entry.kind.startsWith('context.');
    if (filter.value === 'intent') return entry.kind.startsWith('intent.');
    if (filter.value === 'app') return entry.kind.startsWith('app.');
    return entry.kind.endsWith('failed') || entry.resolution === 'failed';
  });
  return list.slice().reverse();
});

const selected = computed(
  () => entries.value.find((entry) => entry.id === selectedId.value) ?? null,
);

const metrics = computed(() => {
  const list = entries.value;
  return {
    total: list.length,
    contexts: list.filter((entry) => entry.kind.startsWith('context.')).length,
    intents: list.filter((entry) => entry.kind.startsWith('intent.')).length,
    failures: list.filter((entry) => entry.kind.endsWith('failed') || entry.resolution === 'failed')
      .length,
    external: list.filter((entry) => entry.direction !== 'local').length,
  };
});

const hasLatticeTrace = computed(
  () => selected.value !== null && selected.value.latticeTraceId !== null,
);

function refresh(): void {
  entries.value = journal?.snapshot() ?? [];
  if (selectedId.value === null && entries.value.length > 0) {
    selectedId.value = entries.value[entries.value.length - 1]?.id ?? null;
  }
  if (
    selectedId.value !== null &&
    !entries.value.some((entry) => entry.id === selectedId.value)
  ) {
    selectedId.value = entries.value[entries.value.length - 1]?.id ?? null;
  }
}

function clearJournal(): void {
  journal?.clear();
  refresh();
}

function focusLatticeTrace(): void {
  const traceId = selected.value?.latticeTraceId;
  if (traceId === null || traceId === undefined) return;
  context?.investigation.setTrace(traceId);
  context?.investigation.requestPanel('traces');
}

function openDirectory(): void {
  void context?.interopHub.openApp('nai.lattice.interop-directory').catch(() => {
    // The directory module may be unavailable in a reduced test host.
  });
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString();
  } catch {
    return iso;
  }
}

function shortId(value: string | null, length = 10): string {
  if (value === null) return '—';
  return value.length <= length ? value : `${value.slice(0, length)}…`;
}

function sourceLabel(entry: InteropJournalEntry): string {
  const source = entry.source;
  if (source === null) return '—';
  return source.instanceId !== undefined ? `${source.appId} · ${source.instanceId}` : source.appId;
}

function targetLabel(entry: InteropJournalEntry): string {
  return entry.destination?.appId ?? '—';
}

function summaryPairs(entry: InteropJournalEntry): Array<{ key: string; value: string }> {
  if (entry.summary === null) return [];
  return Object.entries(entry.summary).map(([key, value]) => ({
    key,
    value: value === null ? 'null' : String(value),
  }));
}

onMounted(() => {
  refresh();
  if (journal !== null) unsubscribe = journal.onChange(refresh);
});

onBeforeUnmount(() => {
  unsubscribe?.();
  unsubscribe = null;
});
</script>

<template>
  <section class="inspector">
    <header class="inspector-head">
      <div>
        <span class="eyebrow">FDC3 INTEROP</span>
        <h2>Inspector</h2>
        <p class="subtle">
          Bounded, session-only envelopes. Payload bodies and custom metadata values are not
          recorded.
        </p>
      </div>
      <div class="head-actions">
        <span class="retention-chip">SESSION · REDACTED</span>
        <span
          class="retention-chip"
          :title="evidenceStatus?.lastError ?? 'asynchronous canonical telemetry evidence'"
        >
          EVIDENCE
          {{
            evidenceStatus
              ? `${evidenceStatus.pending}P/${evidenceStatus.delivered}D/${evidenceStatus.dropped}X`
              : 'OFF'
          }}
        </span>
        <button class="btn" @click="openDirectory">DIRECTORY</button>
        <button class="btn btn--quiet" :disabled="entries.length === 0" @click="clearJournal">
          CLEAR
        </button>
      </div>
    </header>

    <div class="metrics" aria-label="Interop metrics">
      <div class="metric"><span>ENVELOPES</span><strong>{{ metrics.total }}</strong></div>
      <div class="metric"><span>CONTEXTS</span><strong>{{ metrics.contexts }}</strong></div>
      <div class="metric"><span>INTENTS</span><strong>{{ metrics.intents }}</strong></div>
      <div class="metric"><span>FAILURES</span><strong>{{ metrics.failures }}</strong></div>
      <div class="metric"><span>EXTERNAL</span><strong>{{ metrics.external }}</strong></div>
    </div>

    <div class="filters" role="group" aria-label="Filter interop envelopes">
      <button
        v-for="key in FILTERS"
        :key="key"
        class="filter"
        :class="{ 'filter--active': filter === key }"
        @click="filter = key"
      >
        {{ key.toUpperCase() }}
      </button>
    </div>

    <div class="content">
      <div class="table-wrap">
        <table class="inspector-table" aria-label="FDC3 interop envelopes">
          <thead>
            <tr>
              <th scope="col">Time</th>
              <th scope="col">Kind</th>
              <th scope="col">Dir</th>
              <th scope="col">Source</th>
              <th scope="col">Target</th>
              <th scope="col">Context / intent</th>
              <th scope="col">Channel</th>
              <th scope="col">FDC3 trace</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="filtered.length === 0">
              <td colspan="8" class="empty-row">
                {{
                  journal === null
                    ? 'interop journal is unavailable in this host'
                    : 'no FDC3 messages yet — select an instrument in the Markets watchlist or raise an intent'
                }}
              </td>
            </tr>
            <tr
              v-for="entry in filtered"
              :key="entry.id"
              :class="{ 'row--selected': selectedId === entry.id, 'row--failed': entry.resolution === 'failed' }"
              @click="selectedId = entry.id"
            >
              <td class="mono">{{ formatTime(entry.at) }}</td>
              <td class="mono kind-cell">{{ entry.kind }}</td>
              <td class="mono">{{ entry.direction }}</td>
              <td class="mono cell-ellipsis" :title="sourceLabel(entry)">{{ sourceLabel(entry) }}</td>
              <td class="mono cell-ellipsis" :title="targetLabel(entry)">{{ targetLabel(entry) }}</td>
              <td class="mono cell-ellipsis" :title="entry.intent ?? entry.contextType ?? ''">
                {{ entry.intent ?? entry.contextType ?? '—' }}
              </td>
              <td class="mono">{{ entry.channel }}</td>
              <td class="mono" :title="entry.fdc3TraceId ?? ''">{{ shortId(entry.fdc3TraceId) }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <aside class="detail" aria-label="Selected envelope detail">
        <template v-if="selected">
          <div class="detail-head">
            <span class="eyebrow">{{ selected.kind }}</span>
            <span class="mono detail-time">{{ selected.at }}</span>
          </div>
          <dl class="detail-grid">
            <dt>Direction</dt><dd class="mono">{{ selected.direction }}</dd>
            <dt>Channel</dt><dd class="mono">{{ selected.channel }}</dd>
            <dt>Source</dt><dd class="mono wrap">{{ sourceLabel(selected) }}</dd>
            <dt>Destination</dt><dd class="mono wrap">{{ targetLabel(selected) }}</dd>
            <dt>Context</dt><dd class="mono wrap">{{ selected.contextType ?? '—' }}</dd>
            <dt>Intent</dt><dd class="mono wrap">{{ selected.intent ?? '—' }}</dd>
            <dt>Resolution</dt><dd class="mono">{{ selected.resolution ?? '—' }}</dd>
            <dt>Payload</dt><dd class="mono">{{ selected.payloadBytes }} B</dd>
          </dl>

          <section class="trace-block">
            <span class="eyebrow">FDC3 TRACE</span>
            <code class="wrap">{{ selected.fdc3TraceId ?? 'not provided' }}</code>
            <span class="trace-note">
              Workflow identity from FDC3 ContextMetadata. It is not a Lattice/W3C span id.
            </span>
          </section>
          <section class="trace-block">
            <span class="eyebrow">LATTICE TRACE</span>
            <code class="wrap">{{ selected.latticeTraceId ?? 'not present in this context' }}</code>
            <button
              class="btn btn--small"
              :disabled="!hasLatticeTrace"
              @click="focusLatticeTrace"
            >
              FOCUS TRACE
            </button>
          </section>

          <section v-if="summaryPairs(selected).length > 0" class="summary-block">
            <span class="eyebrow">WHITELISTED SUMMARY</span>
            <div class="summary-grid">
              <template v-for="pair in summaryPairs(selected)" :key="pair.key">
                <span class="mono summary-key">{{ pair.key }}</span>
                <span class="mono wrap">{{ pair.value }}</span>
              </template>
            </div>
          </section>

          <section v-if="selected.metadata" class="metadata-block">
            <span class="eyebrow">METADATA FLAGS</span>
            <div class="flag-row">
              <span :class="{ 'flag--on': selected.metadata.hasSignature }">
                signature {{ selected.metadata.hasSignature ? 'present' : 'absent' }}
              </span>
              <span :class="{ 'flag--on': selected.metadata.hasAntiReplay }">
                antiReplay {{ selected.metadata.hasAntiReplay ? 'present' : 'absent' }}
              </span>
              <span :class="{ 'flag--on': selected.metadata.hasCustom }">
                custom {{ selected.metadata.hasCustom ? `${selected.metadata.customBytes} B` : 'absent' }}
              </span>
            </div>
            <span class="trace-note">
              Presence only. Signature/anti-replay values are not verified or persisted.
            </span>
          </section>

          <p v-if="selected.error" class="detail-error" role="alert">{{ selected.error }}</p>

          <p class="redaction">
            REDACTION: payload bodies, custom metadata values and arbitrary context strings are not
            stored. The bounded session journal is local; redacted lifecycle evidence is published
            asynchronously to the canonical Lattice telemetry ledger and never blocks delivery.
          </p>
        </template>
        <p v-else class="empty-detail">select an envelope to inspect its metadata</p>
      </aside>
    </div>
  </section>
</template>

<style scoped>
.inspector {
  display: flex;
  flex-direction: column;
  gap: var(--nai-space-4);
  height: 100%;
  min-height: 0;
  padding: var(--nai-space-5);
  overflow: hidden;
  background: var(--nai-panel);
}

.inspector-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--nai-space-4);
}

.inspector-head h2 {
  margin: var(--nai-space-1) 0 0;
  font-size: 16px;
}

.eyebrow {
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
  letter-spacing: 0.7px;
}

.subtle {
  margin-top: var(--nai-space-2);
  color: var(--nai-muted);
  font-size: var(--nai-font-size-sm);
}

.head-actions {
  display: flex;
  align-items: center;
  gap: var(--nai-space-3);
  flex: none;
}

.retention-chip {
  padding: 1px var(--nai-space-3);
  border: 1px solid var(--nai-line-strong);
  color: var(--nai-muted);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
}

.metrics {
  display: grid;
  grid-template-columns: repeat(5, minmax(80px, 1fr));
  gap: var(--nai-space-2);
}

.metric {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--nai-space-2);
  padding: var(--nai-space-2) var(--nai-space-3);
  border: 1px solid var(--nai-line);
  background: var(--nai-panel-2);
}

.metric span {
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
}

.metric strong {
  color: var(--nai-fg);
  font-family: var(--nai-font-mono);
  font-size: 14px;
  font-variant-numeric: var(--nai-tabular);
}

.filters {
  display: flex;
  gap: var(--nai-space-2);
}

.filter {
  padding: 2px var(--nai-space-3);
  border: 1px solid var(--nai-line);
  background: transparent;
  color: var(--nai-muted);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
}

.filter--active {
  border-color: var(--nai-accent);
  background: var(--nai-selected);
  color: var(--nai-accent-strong);
}

.content {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(280px, 360px);
  gap: var(--nai-space-4);
  min-height: 0;
  flex: 1;
}

.table-wrap {
  min-height: 0;
  overflow: auto;
  border: 1px solid var(--nai-line);
}

.inspector-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--nai-font-size-xs);
}

.inspector-table th {
  position: sticky;
  top: 0;
  z-index: 1;
  padding: var(--nai-space-2);
  border-bottom: 1px solid var(--nai-line-strong);
  background: var(--nai-panel-3);
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
  font-weight: 500;
  letter-spacing: 0.4px;
  text-align: left;
}

.inspector-table td {
  padding: var(--nai-space-2);
  border-bottom: 1px solid var(--nai-row-line);
  vertical-align: top;
}

.inspector-table tbody tr {
  cursor: pointer;
}

.inspector-table tbody tr:hover td {
  background: var(--nai-hover);
}

.row--selected td {
  background: var(--nai-selected) !important;
}

.row--failed td {
  color: var(--nai-bad);
}

.kind-cell {
  white-space: nowrap;
}

.cell-ellipsis {
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.empty-row {
  padding: var(--nai-space-6) !important;
  color: var(--nai-dim);
  text-align: center;
  white-space: normal;
}

.detail {
  min-height: 0;
  padding: var(--nai-space-4);
  border: 1px solid var(--nai-line);
  background: var(--nai-panel-2);
  overflow: auto;
}

.detail-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--nai-space-3);
}

.detail-time {
  color: var(--nai-dim);
  font-size: var(--nai-font-size-xs);
}

.detail-grid {
  display: grid;
  grid-template-columns: 90px minmax(0, 1fr);
  gap: 2px var(--nai-space-3);
  margin: var(--nai-space-3) 0 0;
  font-size: var(--nai-font-size-xs);
}

.detail-grid dt {
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
}

.detail-grid dd {
  margin: 0;
  color: var(--nai-fg);
}

.trace-block,
.summary-block,
.metadata-block {
  display: flex;
  flex-direction: column;
  gap: var(--nai-space-2);
  margin-top: var(--nai-space-4);
  padding-top: var(--nai-space-3);
  border-top: 1px solid var(--nai-line);
}

.trace-block code {
  color: var(--nai-accent);
  font-size: var(--nai-font-size-xs);
}

.wrap {
  overflow-wrap: anywhere;
}

.trace-note {
  color: var(--nai-dim);
  font-size: var(--nai-font-size-xs);
}

.summary-grid {
  display: grid;
  grid-template-columns: minmax(80px, auto) minmax(0, 1fr);
  gap: 2px var(--nai-space-3);
  font-size: var(--nai-font-size-xs);
}

.summary-key {
  color: var(--nai-dim);
}

.flag-row {
  display: flex;
  flex-wrap: wrap;
  gap: var(--nai-space-2);
}

.flag-row span {
  padding: 1px var(--nai-space-2);
  border: 1px solid var(--nai-line);
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
}

.flag-row .flag--on {
  border-color: var(--nai-warn);
  color: var(--nai-warn);
}

.detail-error {
  margin-top: var(--nai-space-3);
  padding: var(--nai-space-2);
  border-left: 2px solid var(--nai-bad);
  background: var(--nai-warn-bg);
  color: var(--nai-bad);
  font-size: var(--nai-font-size-xs);
}

.redaction {
  margin-top: var(--nai-space-4);
  padding-top: var(--nai-space-3);
  border-top: 1px solid var(--nai-line);
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
  line-height: 1.5;
}

.empty-detail {
  color: var(--nai-dim);
  font-size: var(--nai-font-size-sm);
}

.btn {
  align-self: flex-start;
  padding: 3px var(--nai-space-3);
  border: 1px solid var(--nai-line-strong);
  background: var(--nai-panel);
  color: var(--nai-fg);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
  letter-spacing: 0.4px;
}

.btn:hover:not(:disabled) {
  border-color: var(--nai-accent);
  color: var(--nai-accent-strong);
}

.btn:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}

.btn--small {
  padding: 2px var(--nai-space-2);
}

.btn--quiet {
  background: transparent;
  color: var(--nai-muted);
}

@media (max-width: 900px) {
  .content {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: minmax(180px, 1fr) auto;
  }
}

@media (max-width: 560px) {
  .metrics {
    grid-template-columns: repeat(2, minmax(80px, 1fr));
  }
}
</style>
