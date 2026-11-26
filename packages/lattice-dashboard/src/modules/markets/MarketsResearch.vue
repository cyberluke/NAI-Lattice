<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { APP_CONTEXT_KEY } from '../../app-context';
import {
  LATTICE_CONTEXTS,
  LATTICE_INTENTS,
  type Context,
} from '../../extensions/contracts';
import {
  getNpilotBridge,
  type NpilotContextSnapshot,
  type NpilotResearchRequest,
} from '../../npilot/bridge';
import { buildNpilotContextSnapshot, NPILOT_APP_IDS } from '../../npilot/snapshot';
import { formatAsOf } from './provenance';
import ProvenanceBadge from './ProvenanceBadge.vue';

defineProps<{ instanceId?: string }>();

const context = inject(APP_CONTEXT_KEY);
if (context === undefined) throw new Error('markets context is missing');
const appContext = context;
const markets = appContext.markets;
if (markets === undefined) throw new Error('markets store is missing');
const store = markets;

const AUTHORIZED_INTENTS = [
  { intent: LATTICE_INTENTS.viewChart, label: 'VIEW CHART' },
  { intent: LATTICE_INTENTS.viewInstrument, label: 'VIEW INSTRUMENT' },
  { intent: LATTICE_INTENTS.viewNews, label: 'VIEW NEWS' },
  { intent: LATTICE_INTENTS.viewQuote, label: 'VIEW QUOTE' },
  { intent: LATTICE_INTENTS.viewResearch, label: 'VIEW RESEARCH' },
] as const;
const MAX_QUESTION = 2_000;
const MAX_REQUEST_BYTES = 12 * 1024;

const bridge = getNpilotBridge();
const bridgeAvailable = bridge !== null;
const question = ref('');
const lastRequest = ref<NpilotResearchRequest | null>(null);
const lastResult = ref<string | null>(null);
const lastError = ref<string | null>(null);
const bridgeError = ref<string | null>(null);
const timeRange = ref(appContext.interopHub.getWindow());

const selected = store.selected;
const selectedName = store.selectedName;
const providerMeta = store.quotesMeta;
const selectionMeta = store.selectionMeta;
const bridgeStatus = bridgeAvailable ? 'CONNECTED · v1' : 'NOT PRESENT';
const questionLength = computed(() => question.value.length);

const snapshot = computed<NpilotContextSnapshot>(() =>
  buildNpilotContextSnapshot({
    selected: store.selected.value,
    selectedName: store.selectedName.value,
    selectionMeta: selectionMeta.value,
    providerMeta: providerMeta.value,
    hub: appContext.interopHub,
    timeRange: timeRange.value,
  }),
);

const rangeLabel = computed(() => {
  const range = timeRange.value;
  if (range.mode === 'live') return 'LIVE';
  if (range.sinceMs === null || range.untilMs === null) return 'FIXED';
  return `${formatAsOf(range.sinceMs)} → ${formatAsOf(range.untilMs)}`;
});

let unsubscribeWindow: (() => void) | null = null;
let unsubscribeIntent: (() => void) | null = null;

function publishContext(): void {
  if (!bridgeAvailable || bridge?.publishContext === undefined) return;
  bridgeError.value = null;
  try {
    void Promise.resolve(bridge.publishContext(snapshot.value)).catch((error: unknown) => {
      bridgeError.value = error instanceof Error ? error.message : 'N-Pilot context publish failed';
    });
  } catch (error) {
    bridgeError.value = error instanceof Error ? error.message : 'N-Pilot context publish failed';
  }
}

async function raiseStandard(intent: string): Promise<void> {
  lastError.value = null;
  lastResult.value = null;
  const instrument = store.instrumentContext();
  if (instrument === null) {
    lastError.value = 'select an instrument first';
    return;
  }
  try {
    const resolution = await appContext.interopHub.raiseIntent(intent, instrument, undefined, {
      source: { appId: 'nai.lattice.markets-research' },
    });
    lastResult.value = `${resolution.intent} resolved by ${resolution.source.appId}`;
  } catch (error) {
    lastError.value = error instanceof Error ? error.message : 'intent resolution failed';
  }
}

async function prepareResearch(): Promise<void> {
  lastError.value = null;
  lastResult.value = null;
  const text = question.value.trim();
  if (text.length === 0) {
    lastError.value = 'enter a research request first';
    return;
  }
  if (text.length > MAX_QUESTION) {
    lastError.value = `research request exceeds ${MAX_QUESTION} characters`;
    return;
  }
  const request: NpilotResearchRequest = {
    schema: 'nai.npilot.research.v1',
    question: text,
    snapshot: snapshot.value,
  };
  if (JSON.stringify(request).length > MAX_REQUEST_BYTES) {
    lastError.value = `research context exceeds ${MAX_REQUEST_BYTES} bytes`;
    return;
  }
  lastRequest.value = request;

  if (bridge?.research !== undefined) {
    try {
      const result = await bridge.research(request);
      lastResult.value =
        result.status === 'accepted'
          ? `N-Pilot accepted the request${result.executionId ? ` · execution ${result.executionId}` : ''}`
          : `N-Pilot unavailable: ${result.detail ?? 'no detail'}`;
    } catch (error) {
      lastError.value = error instanceof Error ? error.message : 'N-Pilot research bridge failed';
    }
    return;
  }

  const instrument = store.instrumentContext();
  if (instrument === null) {
    lastError.value = 'select an instrument first';
    return;
  }
  const researchContext: Context = {
    type: LATTICE_CONTEXTS.npilotResearch,
    schema: 'nai.npilot.research.v1',
    question: text,
    instrument,
    appIds: [...NPILOT_APP_IDS],
    fdc3TraceId: snapshot.value.fdc3TraceId,
    latticeTraceId: snapshot.value.latticeTraceId,
    timeRange: snapshot.value.timeRange,
    provider: snapshot.value.provider,
  };
  try {
    const resolution = await appContext.interopHub.raiseIntent(
      LATTICE_INTENTS.researchInstrument,
      researchContext,
      'nai.lattice.markets-research',
      { source: { appId: 'nai.lattice.markets-research' } },
    );
    lastResult.value = `local intent delivered to ${resolution.source.appId}; native N-Pilot bridge is not installed`;
  } catch (error) {
    lastError.value = error instanceof Error ? error.message : 'local research intent failed';
  }
}

watch(snapshot, publishContext, { immediate: true, deep: true });

onMounted(() => {
  unsubscribeWindow = appContext.interopHub.onWindow((next) => {
    timeRange.value = { ...next };
  });
  unsubscribeIntent = appContext.interopHub.registerIntentHandler(
    'nai.lattice.markets-research',
    (intent, incoming, metadata) => {
      if (
        intent === LATTICE_INTENTS.researchInstrument &&
        incoming.type === LATTICE_CONTEXTS.npilotResearch
      ) {
        const text = typeof incoming['question'] === 'string' ? incoming['question'].slice(0, MAX_QUESTION) : '';
        lastRequest.value = {
          schema: 'nai.npilot.research.v1',
          question: text,
          snapshot: snapshot.value,
        };
        lastResult.value = 'ResearchInstrument received at the local FDC3 boundary';
      } else if (
        intent === LATTICE_INTENTS.viewResearch &&
        incoming.type === 'fdc3.instrument'
      ) {
        store.selectFromContext(incoming, metadata ?? null);
      }
    },
  );
});

onBeforeUnmount(() => {
  unsubscribeWindow?.();
  unsubscribeWindow = null;
  unsubscribeIntent?.();
  unsubscribeIntent = null;
});
</script>

<template>
  <section class="research-panel">
    <header class="panel-head">
      <div>
        <span class="eyebrow">N-PILOT · PERMISSION-SCOPED</span>
        <h2>Research</h2>
        <p class="subtle">
          The selected instrument and application context are exposed to the existing Mastra
          sidecar through a narrow bridge. No separate agent runtime is created.
        </p>
      </div>
      <span class="bridge-chip" :class="{ 'bridge-chip--on': bridgeAvailable }">{{ bridgeStatus }}</span>
    </header>

    <div class="context-grid">
      <div class="context-cell">
        <span class="label">INSTRUMENT</span>
        <strong class="mono">{{ selected || '—' }}</strong>
        <span class="muted">{{ selectedName ?? 'no instrument selected' }}</span>
      </div>
      <div class="context-cell">
        <span class="label">FDC3 TRACE</span>
        <code class="wrap">{{ snapshot.fdc3TraceId ?? 'not provided' }}</code>
        <span class="muted">FDC3 workflow identity, not a W3C span id</span>
      </div>
      <div class="context-cell">
        <span class="label">LATTICE TRACE</span>
        <code class="wrap">{{ snapshot.latticeTraceId ?? 'not present' }}</code>
        <span class="muted">Read only from nai.lattice.trace</span>
      </div>
      <div class="context-cell">
        <span class="label">TIME WINDOW</span>
        <strong class="mono">{{ rangeLabel }}</strong>
        <span class="muted">{{ timeRange.mode }}</span>
      </div>
      <div class="context-cell">
        <span class="label">DATA PROVENANCE</span>
        <ProvenanceBadge :meta="providerMeta" />
        <span class="muted">{{ providerMeta?.provider ?? 'no provider' }}</span>
      </div>
    </div>

    <p class="bridge-note" :class="{ 'bridge-note--off': !bridgeAvailable }">
      <template v-if="bridgeAvailable">
        The host injected <code>window.naiNpilot</code> v1. Context snapshots are published to the
        existing N-Pilot sidecar; a research request returns acceptance, never a fabricated answer.
      </template>
      <template v-else>
        The native NAI OS/Mastra bridge is not installed in this WebView. No agent runtime has been
        created. The panel can still prepare and deliver a permission-scoped context to the local
        FDC3 intent boundary.
      </template>
    </p>
    <p v-if="bridgeError" class="alert" role="alert">{{ bridgeError }}</p>

    <section class="request-block">
      <div class="request-head">
        <span class="eyebrow">RESEARCH REQUEST</span>
        <span class="muted mono">{{ questionLength }} / {{ MAX_QUESTION }}</span>
      </div>
      <textarea
        v-model="question"
        class="question"
        :maxlength="MAX_QUESTION"
        rows="3"
        spellcheck="false"
        placeholder="Ask about the selected instrument. The request is scoped to the context above."
      />
      <div class="request-actions">
        <button class="btn btn--primary" @click="prepareResearch">PREPARE N-PILOT CONTEXT</button>
        <button class="btn btn--quiet" @click="publishContext">PUBLISH SNAPSHOT</button>
      </div>
    </section>

    <section class="intent-block">
      <div class="request-head">
        <span class="eyebrow">AUTHORIZED FDC3 INTENTS</span>
        <span class="muted">resolved through LatticeInteropHub</span>
      </div>
      <div class="intent-grid">
        <button
          v-for="entry in AUTHORIZED_INTENTS"
          :key="entry.intent"
          class="btn"
          :disabled="selected.length === 0"
          @click="raiseStandard(entry.intent)"
        >
          {{ entry.label }}
          <span class="intent-name mono">{{ entry.intent }}</span>
        </button>
      </div>
    </section>

    <p v-if="lastError" class="alert" role="alert">{{ lastError }}</p>
    <p v-if="lastResult" class="alert alert--ok" role="status">{{ lastResult }}</p>

    <section v-if="lastRequest" class="request-preview">
      <span class="eyebrow">LAST PREPARED CONTEXT</span>
      <p class="question-preview">{{ lastRequest.question }}</p>
      <div class="preview-grid">
        <span class="label">SCHEMA</span><code>{{ lastRequest.schema }}</code>
        <span class="label">INSTRUMENT</span><code>{{ lastRequest.snapshot.instrument?.symbol ?? '—' }}</code>
        <span class="label">FDC3 TRACE</span><code class="wrap">{{ lastRequest.snapshot.fdc3TraceId ?? '—' }}</code>
        <span class="label">LATTICE TRACE</span><code class="wrap">{{ lastRequest.snapshot.latticeTraceId ?? '—' }}</code>
        <span class="label">APPS</span><code class="wrap">{{ lastRequest.snapshot.appIds.join(', ') }}</code>
      </div>
    </section>

    <footer class="panel-footer">
      Permission scope: instrument, Lattice app ids, time window, FDC3/Lattice trace ids and provider
      provenance only. No telemetry record bodies, arbitrary context payloads, user identity or
      credentials leave this panel.
    </footer>
  </section>
</template>

<style scoped>
.research-panel {
  display: flex;
  flex-direction: column;
  gap: var(--nai-space-3);
  height: 100%;
  min-height: 0;
  padding: var(--nai-space-4);
  overflow: auto;
  background: var(--nai-panel);
}

.panel-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--nai-space-4);
  padding-bottom: var(--nai-space-3);
  border-bottom: 1px solid var(--nai-line);
}

.panel-head h2 {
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
  max-width: 640px;
  margin-top: var(--nai-space-2);
  color: var(--nai-muted);
  font-size: var(--nai-font-size-sm);
}

.bridge-chip {
  flex: none;
  padding: 1px var(--nai-space-3);
  border: 1px solid var(--nai-warn);
  color: var(--nai-warn);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
}

.bridge-chip--on {
  border-color: var(--nai-ok);
  color: var(--nai-ok);
}

.context-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: var(--nai-space-2);
}

.context-cell {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: var(--nai-space-2) var(--nai-space-3);
  border: 1px solid var(--nai-line);
  background: var(--nai-panel-2);
  min-width: 0;
}

.label {
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
}

.context-cell strong,
.context-cell code {
  color: var(--nai-fg);
  font-size: var(--nai-font-size-xs);
}

.muted {
  color: var(--nai-dim);
  font-size: var(--nai-font-size-xs);
}

.wrap {
  overflow-wrap: anywhere;
}

.bridge-note {
  padding: var(--nai-space-3);
  border-left: 2px solid var(--nai-ok);
  background: var(--nai-accent-bg);
  color: var(--nai-fg-soft);
  font-size: var(--nai-font-size-sm);
}

.bridge-note--off {
  border-color: var(--nai-warn);
  background: var(--nai-warn-bg);
  color: var(--nai-muted);
}

.request-block,
.intent-block,
.request-preview {
  display: flex;
  flex-direction: column;
  gap: var(--nai-space-2);
  padding: var(--nai-space-3);
  border: 1px solid var(--nai-line);
  background: var(--nai-panel-2);
}

.request-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--nai-space-3);
}

.question {
  width: 100%;
  padding: var(--nai-space-3);
  border: 1px solid var(--nai-line-strong);
  background: var(--nai-panel);
  color: var(--nai-fg);
  font-family: var(--nai-font-ui);
  font-size: var(--nai-font-size-sm);
  resize: vertical;
}

.question:focus-visible {
  outline: 1px solid var(--nai-focus);
}

.request-actions {
  display: flex;
  gap: var(--nai-space-2);
}

.intent-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: var(--nai-space-2);
}

.intent-grid .btn {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  height: auto;
  padding: var(--nai-space-2) var(--nai-space-3);
  text-align: left;
}

.intent-name {
  color: var(--nai-dim);
  font-size: var(--nai-font-size-xs);
}

.question-preview {
  color: var(--nai-fg-soft);
  font-size: var(--nai-font-size-sm);
  line-height: 1.5;
}

.preview-grid {
  display: grid;
  grid-template-columns: 110px minmax(0, 1fr);
  gap: 2px var(--nai-space-3);
  font-size: var(--nai-font-size-xs);
}

.preview-grid code {
  color: var(--nai-accent);
}

.alert {
  padding: var(--nai-space-2) var(--nai-space-3);
  border-left: 2px solid var(--nai-warn);
  background: var(--nai-warn-bg);
  color: var(--nai-warn);
  font-size: var(--nai-font-size-sm);
}

.alert--ok {
  border-color: var(--nai-ok);
  background: var(--nai-accent-bg);
  color: var(--nai-ok);
}

.btn {
  height: 24px;
  padding: 0 var(--nai-space-3);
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

.btn--primary {
  border-color: var(--nai-accent);
  background: var(--nai-accent-bg);
  color: var(--nai-accent-strong);
}

.btn--quiet {
  background: transparent;
  color: var(--nai-muted);
}

.panel-footer {
  margin-top: auto;
  padding-top: var(--nai-space-2);
  border-top: 1px solid var(--nai-line);
  color: var(--nai-dim);
  font-size: var(--nai-font-size-xs);
  line-height: 1.5;
}

.mono {
  font-family: var(--nai-font-mono);
}
</style>
