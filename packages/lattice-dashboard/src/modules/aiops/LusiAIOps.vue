<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { HostMetricsStore } from '../../host/host-metrics';
import {
  NPILOT_AIOPS_CONTEXT_BYTES,
  getNpilotBridge,
  type NpilotAIOpsIntent,
  type NpilotAIOpsRequest,
} from '../../npilot/bridge';
import { formatDateTime } from '../../ui/format';
import { buildAiopsContext, buildAiopsPrompt, buildAiopsView } from './aiops';

defineProps<{ instanceId?: string }>();

const store = new HostMetricsStore();
const metrics = store.metrics;
const error = store.error;
const stale = store.stale;
const loading = store.loading;
const unsupported = store.unsupported;
const lastFetchedAt = store.lastFetchedAt;

const bridge = getNpilotBridge();
const aiops = bridge?.aiops;
const bridgeState =
  bridge === null ? 'NOT PRESENT' : aiops === undefined ? 'AIOPS METHOD MISSING' : 'CONNECTED · v1';

const view = computed(() => buildAiopsView(metrics.value?.lusi ?? null));
const sampleLabel = computed(() => formatDateTime(view.value.sampledAt));
const fetchedLabel = computed(() => formatDateTime(lastFetchedAt.value));
const bridgeReady = computed(() => aiops !== undefined);

type StatusTone = 'ok' | 'warn' | 'error';
interface AiopsStatus {
  tone: StatusTone;
  text: string;
}

const busy = ref<NpilotAIOpsIntent | null>(null);
const prepared = ref<NpilotAIOpsRequest | null>(null);
const status = ref<AiopsStatus | null>(null);
const copyError = ref<string | null>(null);

const canPrepare = computed(() => metrics.value !== null);
const canApply = computed(() => {
  if (metrics.value === null) return false;
  if (!view.value.present) return true; // a missing gateway is a repair target
  if (view.value.state !== 'live') return true; // stale/unreachable/not_running
  return view.value.nonReady > 0;
});
const applyHint = computed(() => {
  if (metrics.value === null) return 'waiting for host metrics';
  if (!view.value.present) return 'engine absent · start/diagnose target';
  if (view.value.state !== 'live') return `engine state "${view.value.state}" · repair target`;
  const count = view.value.nonReady;
  if (count === 0) return 'all published lanes ready · nothing to repair';
  return `${count} lane${count === 1 ? '' : 's'} not ready`;
});

function byteLength(value: string): number {
  return typeof TextEncoder === 'undefined' ? value.length : new TextEncoder().encode(value).length;
}

function refresh(): void {
  void store.refresh();
}

async function run(intent: NpilotAIOpsIntent): Promise<void> {
  status.value = null;
  copyError.value = null;
  if (metrics.value === null) {
    status.value = { tone: 'warn', text: 'Host metrics are not loaded; no AIOps context was prepared.' };
    return;
  }
  const context = buildAiopsContext(view.value);
  const contextBytes = byteLength(JSON.stringify(context));
  if (contextBytes > NPILOT_AIOPS_CONTEXT_BYTES) {
    status.value = {
      tone: 'error',
      text: `AIOps context exceeds the ${NPILOT_AIOPS_CONTEXT_BYTES}-byte bound; nothing was sent.`,
    };
    return;
  }
  const request: NpilotAIOpsRequest = {
    schema: 'nai.npilot.aiops.v1',
    product: 'lusi',
    skill: 'lusi-aiops',
    intent,
    prompt: buildAiopsPrompt(intent, view.value),
    context,
  };
  prepared.value = request;
  if (aiops === undefined) {
    status.value = {
      tone: 'warn',
      text:
        bridge === null
          ? 'N-Pilot bridge is not installed in this WebView. The bounded request was prepared locally; nothing was sent or executed.'
          : 'The injected N-Pilot bridge v1 does not expose aiops(). The bounded request was prepared locally; nothing was sent or executed.',
    };
    return;
  }
  busy.value = intent;
  try {
    const result = await aiops(request);
    if (result.status === 'accepted') {
      status.value = {
        tone: 'ok',
        text: `N-Pilot accepted the ${intent} request${
          result.executionId === undefined ? '' : ` · execution ${result.executionId}`
        }. Evidence must come from the host lane observation, not this acceptance.`,
      };
    } else {
      status.value = {
        tone: 'warn',
        text: `N-Pilot unavailable: ${result.detail ?? 'no detail supplied'}. Nothing was executed from Lattice.`,
      };
    }
  } catch (caught) {
    status.value = {
      tone: 'error',
      text: caught instanceof Error ? caught.message : 'N-Pilot AIOps bridge failed',
    };
  } finally {
    busy.value = null;
  }
}

async function copyText(value: string, label: string): Promise<void> {
  copyError.value = null;
  try {
    if (typeof navigator === 'undefined' || navigator.clipboard === undefined) {
      throw new Error('clipboard API is unavailable');
    }
    await navigator.clipboard.writeText(value);
    status.value = { tone: 'ok', text: `${label} copied. No execution was performed.` };
  } catch (caught) {
    copyError.value =
      caught instanceof Error
        ? `${caught.message}; select the prompt text and copy it manually.`
        : 'clipboard is unavailable; select the prompt text and copy it manually.';
  }
}

function copyPrompt(): void {
  const request = prepared.value;
  if (request === null) return;
  void copyText(request.prompt, 'AIOps prompt');
}

function copyRequest(): void {
  const request = prepared.value;
  if (request === null) return;
  void copyText(JSON.stringify(request, null, 2), 'AIOps request');
}

// One-shot refresh on mount: Host & GPU owns continuous polling. AIOps
// re-samples on demand instead of polling the same endpoint twice.
onMounted(() => refresh());
onBeforeUnmount(() => store.dispose());
</script>

<template>
  <section class="aiops-panel" aria-label="LUSI AIOps operational diagnosis">
    <header class="panel-toolbar">
      <span class="panel-title">lusi aiops</span>
      <span
        class="state-chip"
        :class="`state-chip--${view.state}`"
        :title="view.reason ?? undefined"
      >
        {{ view.state }}
      </span>
      <span class="bridge-chip" :class="{ 'bridge-chip--on': bridgeReady }">{{ bridgeState }}</span>
      <span class="toolbar-spacer" />
      <span v-if="stale" class="tone--warn">host metrics stale · {{ fetchedLabel }}</span>
      <span v-else-if="error !== null" class="tone--bad" :title="error">host metrics error</span>
      <span v-else class="panel-meta">fetched {{ fetchedLabel }}</span>
      <button type="button" :disabled="loading" @click="refresh">REFRESH</button>
    </header>

    <div v-if="unsupported" class="panel-state" role="status">
      <strong>host metrics not wired</strong>
      <span>
        This host does not serve <code>/lattice/api/host-metrics</code> (HTTP 404). AIOps has no
        engine or lane evidence and will not invent one.
      </span>
    </div>
    <div
      v-else-if="metrics === null && error !== null"
      class="panel-state panel-state--error"
      role="alert"
    >
      <span>{{ error }}</span>
      <button type="button" @click="refresh">RETRY</button>
    </div>
    <div v-else-if="metrics === null" class="panel-state">
      <span v-if="loading">Loading LUSI operational state…</span>
      <span v-else>LUSI operational state is unavailable.</span>
    </div>

    <div v-else class="aiops-scroll nai-scroll">
      <section class="block" aria-labelledby="aiops-engine-heading">
        <div class="block-head">
          <h2 id="aiops-engine-heading">engine</h2>
          <span class="panel-meta">{{ view.protocol ?? 'protocol not reported' }}</span>
          <span class="toolbar-spacer" />
          <span class="panel-meta">sample {{ sampleLabel }}</span>
        </div>
        <dl class="facts">
          <div class="fact">
            <dt>state</dt>
            <dd :class="`tone--${view.state === 'live' ? 'ok' : 'warn'}`">{{ view.state }}</dd>
          </div>
          <div class="fact">
            <dt>version</dt>
            <dd>{{ view.version ?? 'not reported' }}</dd>
          </div>
          <div class="fact">
            <dt>sample time</dt>
            <dd class="nai-numbers">{{ sampleLabel }}</dd>
          </div>
          <div class="fact fact--wide">
            <dt>loopback endpoint</dt>
            <dd class="mono wrap" :title="view.baseUrl ?? ''">
              {{ view.baseUrl ?? 'not reported' }}
              <template v-if="view.port !== null"> · port {{ view.port }}</template>
              <template v-if="view.apiVersion !== null"> · API {{ view.apiVersion }}</template>
            </dd>
          </div>
          <div v-if="view.instanceId !== null || view.pid !== null" class="fact">
            <dt>instance / pid</dt>
            <dd class="mono">
              {{ view.instanceId ?? '—' }}
              <template v-if="view.pid !== null"> · {{ view.pid }}</template>
            </dd>
          </div>
          <div v-if="view.apis.length > 0" class="fact fact--wide">
            <dt>known APIs</dt>
            <dd class="api-list">
              <span
                v-for="api in view.apis"
                :key="`${api.method} ${api.path}`"
                class="api-item"
              >
                <code>{{ api.method }} {{ api.path }}</code>
                <span v-if="api.description !== null" class="panel-meta">
                  {{ api.description }}
                </span>
              </span>
            </dd>
          </div>
          <div v-if="view.ollamaCompat !== null" class="fact fact--wide">
            <dt>ollama-compatible</dt>
            <dd class="mono wrap">
              {{ view.ollamaCompat.baseUrl ?? 'not reported' }}
              <template v-if="view.ollamaCompat.model !== null">
                · {{ view.ollamaCompat.model }}
              </template>
            </dd>
          </div>
          <div class="fact fact--wide">
            <dt>discovery path</dt>
            <dd class="mono wrap" :title="view.discoveryPath ?? ''">
              {{ view.discoveryPath ?? 'not reported' }}
            </dd>
          </div>
          <div v-if="view.reason !== null" class="fact fact--wide">
            <dt>host reason</dt>
            <dd class="tone--warn wrap">{{ view.reason }}</dd>
          </div>
        </dl>
        <p v-if="!view.present" class="honest-gap" role="status">
          Host metrics contain no <code>lusi</code> block. Engine state and every lane are unknown;
          absence is not proof that LUSI is stopped.
        </p>
      </section>

      <section class="block" aria-labelledby="aiops-lanes-heading">
        <div class="block-head">
          <h2 id="aiops-lanes-heading">lanes</h2>
          <span class="panel-meta">
            {{ view.lanes.length }} published · {{ view.nonReady }} not ready
          </span>
          <span class="toolbar-spacer" />
          <span class="panel-meta">readiness is evidence, not presence</span>
        </div>
        <p v-if="view.lanes.length === 0" class="honest-gap" role="status">
          No capability lane was published. Lane availability stays unknown; no model is assumed.
        </p>
        <div v-else class="lane-table-wrap">
          <table class="lane-table">
            <caption class="caption">
              LUSI models/v1 lane readiness from the host sample
            </caption>
            <thead>
              <tr>
                <th scope="col">lane</th>
                <th scope="col">state</th>
                <th scope="col">model</th>
                <th scope="col">device</th>
                <th scope="col">backend / provider</th>
                <th scope="col">detail</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="lane in view.lanes"
                :key="lane.lane"
                class="lane-row"
                :class="`lane-row--${lane.state}`"
              >
                <th scope="row" class="lane-name">{{ lane.lane }}</th>
                <td>
                  <span class="lane-state" :class="`lane-state--${lane.state}`">
                    {{ lane.state }}
                  </span>
                </td>
                <td class="mono wrap">{{ lane.model ?? '—' }}</td>
                <td class="mono">{{ lane.device ?? '—' }}</td>
                <td class="mono wrap">{{ lane.backend ?? lane.provider ?? '—' }}</td>
                <td class="lane-detail">
                  <span class="wrap">{{ lane.detail ?? '—' }}</span>
                  <span v-if="lane.reason !== null" class="lane-reason wrap">{{ lane.reason }}</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="block" aria-labelledby="aiops-diagnosis-heading">
        <div class="block-head">
          <h2 id="aiops-diagnosis-heading">diagnosis</h2>
          <span class="panel-meta">explicit about stale, unknown and absent signals</span>
        </div>
        <ul class="diagnosis" role="status">
          <li v-for="entry in view.diagnosis" :key="entry">{{ entry }}</li>
        </ul>
      </section>

      <section class="block" aria-labelledby="aiops-actions-heading">
        <div class="block-head">
          <h2 id="aiops-actions-heading">n-pilot actions</h2>
          <span class="panel-meta">bounded handoff · no shell, pip or config mutation</span>
        </div>
        <p class="boundary-note">
          Each action sends only <code>nai.npilot.aiops.v1</code> with the small
          <code>nai.lusi.aiops.context.v1</code> below to the host bridge. Lattice does not invoke
          Tauri, run shell commands, install packages or edit configuration. The Seelen-UI host owns
          execution and approval.
        </p>
        <div class="action-row">
          <button
            type="button"
            class="btn btn--primary"
            :disabled="busy !== null || !canPrepare"
            @click="run('diagnose')"
          >
            DIAGNOSE WITH N-PILOT
          </button>
          <button
            type="button"
            class="btn"
            :disabled="busy !== null || !canPrepare"
            @click="run('plan')"
          >
            PLAN REPAIR
          </button>
          <button
            type="button"
            class="btn"
            :disabled="busy !== null || !canPrepare || !canApply"
            :title="applyHint"
            @click="run('apply')"
          >
            APPLY VIA N-PILOT
          </button>
          <span v-if="busy !== null" class="panel-meta" role="status">
            REQUESTING {{ busy.toUpperCase() }}…
          </span>
          <span v-else-if="!canApply" class="panel-meta">{{ applyHint }}</span>
        </div>
        <p class="bridge-note" :class="{ 'bridge-note--off': !bridgeReady }">
          <template v-if="bridgeReady">
            Host injected <code>window.naiNpilot</code> v1 with <code>aiops()</code>. Acceptance means
            the host queued the bounded request; it is not repair evidence.
          </template>
          <template v-else>
            AIOps execution is unavailable in this WebView. Prepare an action and copy the prompt or
            request to N-Pilot manually; no success is simulated here.
          </template>
        </p>

        <p
          v-if="status !== null"
          class="alert"
          :class="`alert--${status.tone}`"
          :role="status.tone === 'error' ? 'alert' : 'status'"
          aria-live="polite"
        >
          {{ status.text }}
        </p>
        <p v-if="copyError !== null" class="alert alert--warn" role="alert">{{ copyError }}</p>

        <div v-if="prepared !== null" class="prepared">
          <div class="prepared-head">
            <span class="eyebrow">PREPARED · {{ prepared.intent.toUpperCase() }}</span>
            <span class="panel-meta">
              context {{ Object.keys(prepared.context.lanes).length }} lanes ·
              {{ prepared.context.diagnosis.length }} diagnosis entries ·
              {{ prepared.context.schema }}
            </span>
          </div>
          <textarea
            class="prompt"
            readonly
            rows="6"
            spellcheck="false"
            aria-label="Prepared bounded N-Pilot AIOps prompt"
            :value="prepared.prompt"
          />
          <div class="prepared-actions">
            <button type="button" class="btn btn--quiet" @click="copyPrompt">COPY PROMPT</button>
            <button type="button" class="btn btn--quiet" @click="copyRequest">
              COPY REQUEST JSON
            </button>
          </div>
          <details class="context-details">
            <summary>context facts</summary>
            <pre class="context-json">{{ JSON.stringify(prepared.context, null, 2) }}</pre>
          </details>
        </div>

        <p class="metrics-pointer">
          Raw CPU, memory, GPU, NPU and host charts belong to the read-only
          <strong>Host &amp; GPU</strong> module. This panel does not duplicate them.
        </p>
      </section>
    </div>
  </section>
</template>

<style scoped>
/* Theme contract: shared --nai-* Saigon tokens only. */
.aiops-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--nai-panel-2);
}

.panel-toolbar {
  display: flex;
  align-items: center;
  gap: var(--nai-space-3);
  flex: 0 0 auto;
  min-height: var(--nai-toolbar-h);
  padding: 0 var(--nai-space-4);
  border-bottom: var(--nai-hairline) solid var(--nai-line);
  background: var(--nai-panel);
  overflow: auto;
}

.panel-title {
  color: var(--nai-accent);
  font-size: 9px;
  text-transform: uppercase;
  letter-spacing: 0.8px;
  white-space: nowrap;
}

.panel-meta {
  color: var(--nai-dim);
  font-size: 9px;
  white-space: nowrap;
}

.toolbar-spacer {
  flex: 1 1 auto;
}

.state-chip,
.bridge-chip {
  padding: 0 var(--nai-space-3);
  border: var(--nai-hairline) solid var(--nai-line-strong);
  color: var(--nai-muted);
  font-family: var(--nai-font-mono);
  font-size: 9px;
  text-transform: uppercase;
  letter-spacing: 0.5px;
  white-space: nowrap;
}

.state-chip--live {
  border-color: var(--nai-ok);
  color: var(--nai-ok);
}

.state-chip--unreachable,
.state-chip--not_running {
  border-color: var(--nai-warn);
  color: var(--nai-warn);
}

.bridge-chip--on {
  border-color: var(--nai-ok);
  color: var(--nai-ok);
}

button {
  height: 22px;
  padding: 0 var(--nai-space-3);
  border: var(--nai-hairline) solid var(--nai-line-strong);
  border-radius: 0;
  background: transparent;
  color: var(--nai-muted);
  font-family: var(--nai-font-mono);
  font-size: 9px;
  letter-spacing: 0.5px;
  text-transform: uppercase;
}

button:hover:not(:disabled) {
  border-color: var(--nai-accent);
  background: var(--nai-hover);
  color: var(--nai-accent);
}

button:focus-visible,
textarea:focus-visible,
summary:focus-visible {
  outline: 1px solid var(--nai-focus);
  outline-offset: 1px;
}

button:disabled {
  cursor: not-allowed;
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

.panel-state strong {
  color: var(--nai-fg);
  font-size: 10px;
  font-weight: 400;
  letter-spacing: 0.6px;
  text-transform: uppercase;
}

.aiops-scroll {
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

.block-head {
  display: flex;
  align-items: baseline;
  gap: var(--nai-space-3);
  margin-bottom: var(--nai-space-3);
}

.block h2 {
  margin: 0;
  color: var(--nai-accent);
  font-size: 9px;
  font-weight: 400;
  text-transform: uppercase;
  letter-spacing: 0.8px;
}

.facts {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: var(--nai-space-3);
  margin: 0;
}

.fact {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.fact--wide {
  grid-column: span 2;
}

.fact dt {
  color: var(--nai-dim);
  font-size: 9px;
  text-transform: uppercase;
  letter-spacing: 0.5px;
}

.api-list {
  display: grid;
  gap: 2px;
}

.api-item {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--nai-space-2);
}

.api-item code {
  color: var(--nai-accent);
  font-family: var(--nai-font-mono);
  font-size: 10px;
}

.fact dd {
  margin: 0;
  color: var(--nai-fg-soft);
  font-size: 10px;
  line-height: 1.4;
  overflow-wrap: anywhere;
}

.lane-table-wrap {
  overflow-x: auto;
}

.lane-table {
  width: 100%;
  border-collapse: collapse;
  table-layout: fixed;
  font-size: 10px;
}

.caption {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
  border: 0;
}

.lane-table th,
.lane-table td {
  padding: var(--nai-space-2);
  border-bottom: var(--nai-hairline) solid var(--nai-line);
  text-align: left;
  vertical-align: top;
}

.lane-table thead th {
  color: var(--nai-dim);
  font-size: 9px;
  font-weight: 400;
  letter-spacing: 0.5px;
  text-transform: uppercase;
}

.lane-table thead th:nth-child(1) {
  width: 11%;
}

.lane-table thead th:nth-child(2) {
  width: 12%;
}

.lane-table thead th:nth-child(3) {
  width: 20%;
}

.lane-table thead th:nth-child(4) {
  width: 10%;
}

.lane-table thead th:nth-child(5) {
  width: 16%;
}

.lane-name {
  color: var(--nai-fg);
  font-family: var(--nai-font-mono);
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.3px;
  text-transform: uppercase;
}

.lane-row--ready {
  border-left: 2px solid var(--nai-ok);
}

.lane-row--stale,
.lane-row--unknown {
  border-left: 2px solid var(--nai-warn);
}

.lane-row--unavailable {
  border-left: 2px solid var(--nai-bad);
}

.lane-state {
  font-family: var(--nai-font-mono);
  font-size: 8px;
  letter-spacing: 0.4px;
  text-transform: uppercase;
}

.lane-state--ready {
  color: var(--nai-ok);
}

.lane-state--stale,
.lane-state--unknown {
  color: var(--nai-warn);
}

.lane-state--unavailable {
  color: var(--nai-bad);
}

.lane-detail {
  color: var(--nai-muted);
}

.lane-reason {
  display: block;
  margin-top: 2px;
  color: var(--nai-warn);
  line-height: 1.45;
}

.diagnosis {
  display: flex;
  flex-direction: column;
  gap: var(--nai-space-2);
  margin: 0;
  padding: 0;
  list-style: none;
}

.diagnosis li {
  padding-left: var(--nai-space-3);
  border-left: 2px solid var(--nai-line-strong);
  color: var(--nai-muted);
  font-size: 10px;
  line-height: 1.5;
}

.boundary-note,
.bridge-note,
.metrics-pointer {
  margin: 0 0 var(--nai-space-3);
  color: var(--nai-muted);
  font-size: var(--nai-font-size-sm);
  line-height: 1.5;
}

.boundary-note code,
.bridge-note code,
.honest-gap code,
.metrics-pointer code {
  color: var(--nai-search);
  font-family: var(--nai-font-mono);
  font-size: 9px;
}

.bridge-note {
  padding: var(--nai-space-2) var(--nai-space-3);
  border-left: 2px solid var(--nai-ok);
  background: var(--nai-accent-bg);
  color: var(--nai-fg-soft);
}

.bridge-note--off {
  border-color: var(--nai-warn);
  background: var(--nai-warn-bg);
}

.action-row,
.prepared-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--nai-space-2);
  margin-bottom: var(--nai-space-3);
}

.btn--primary {
  border-color: var(--nai-accent);
  background: var(--nai-accent-bg);
  color: var(--nai-accent-strong);
}

.btn--quiet {
  background: transparent;
  color: var(--nai-muted);
}

.prepared {
  display: flex;
  flex-direction: column;
  gap: var(--nai-space-2);
  margin-top: var(--nai-space-3);
  padding: var(--nai-space-3);
  border: var(--nai-hairline) solid var(--nai-line);
  background: var(--nai-panel);
}

.prepared-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--nai-space-2);
}

.prompt {
  width: 100%;
  padding: var(--nai-space-2);
  border: var(--nai-hairline) solid var(--nai-line-strong);
  background: var(--nai-panel-2);
  color: var(--nai-fg-soft);
  font-family: var(--nai-font-mono);
  font-size: 9px;
  line-height: 1.45;
  resize: vertical;
}

.context-details summary {
  color: var(--nai-dim);
  font-size: 9px;
  letter-spacing: 0.5px;
  text-transform: uppercase;
  cursor: pointer;
}

.context-json {
  margin: var(--nai-space-2) 0 0;
  padding: var(--nai-space-2);
  max-height: 220px;
  overflow: auto;
  border: var(--nai-hairline) solid var(--nai-line);
  background: var(--nai-panel-2);
  color: var(--nai-muted);
  font-family: var(--nai-font-mono);
  font-size: 9px;
  line-height: 1.4;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.metrics-pointer {
  margin: var(--nai-space-3) 0 0;
  color: var(--nai-dim);
}

.alert {
  margin: 0 0 var(--nai-space-3);
  padding: var(--nai-space-2) var(--nai-space-3);
  border-left: 2px solid var(--nai-warn);
  background: var(--nai-warn-bg);
  color: var(--nai-warn);
  font-size: var(--nai-font-size-sm);
  line-height: 1.45;
}

.alert--ok {
  border-color: var(--nai-ok);
  background: var(--nai-accent-bg);
  color: var(--nai-ok);
}

.alert--warn {
  border-color: var(--nai-warn);
  background: var(--nai-warn-bg);
  color: var(--nai-warn);
}

.alert--error {
  border-color: var(--nai-bad);
  background: var(--nai-warn-bg);
  color: var(--nai-bad);
}

.honest-gap {
  margin: 0;
  color: var(--nai-muted);
  font-size: 10px;
  line-height: 1.5;
}

.eyebrow {
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
  letter-spacing: 0.7px;
}

.mono {
  font-family: var(--nai-font-mono);
}

.wrap {
  overflow-wrap: anywhere;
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
</style>
