<script setup lang="ts">
/**
 * Widget Fabric: the dashboard view of the declarative toolbar data plane.
 *
 * The desktop shell (NAI OS) owns the composition profile and rendering. This
 * module only shows the host-owned catalog, live typed values and provenance so
 * an operator can see exactly what a toolbar widget would consume.
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';

interface WidgetSizing {
  minWidth: number;
  preferredWidth: number;
  priority: number;
  collapsible: boolean;
}

interface WidgetAction {
  id: string;
  label: string;
  kind: string;
  target: string;
}

interface WidgetDescriptor {
  schema: string;
  id: string;
  provider: string;
  title: string;
  description: string;
  category: string;
  presentation: string[];
  channels: string[];
  primaryChannel: string;
  sizing: WidgetSizing;
  actions: WidgetAction[];
  source: string;
  moduleId?: string;
  available: boolean;
  unavailableReason?: string;
  value?: WidgetValue;
}

interface ChannelValue {
  value: unknown;
  unit?: string;
  state: string;
  detail?: string;
}

interface WidgetValue {
  state: string;
  sampledAt: number;
  source: string;
  label: string;
  value: unknown;
  unit?: string;
  detail?: string;
  channels: Record<string, ChannelValue>;
  messages: string[];
}

interface WidgetSnapshot {
  schema: string;
  generatedAt: number;
  source: string;
  host?: { version?: string; features?: string[] };
  widgets: WidgetDescriptor[];
  missing?: string[];
}

const CATALOG_URL = '/lattice/api/widgets';
const SNAPSHOT_URL = '/lattice/api/widgets/snapshot';
const POLL_MS = 2_000;

const widgets = ref<WidgetDescriptor[]>([]);
const generatedAt = ref<number | null>(null);
const hostVersion = ref<string | null>(null);
const loading = ref(true);
const error = ref<string | null>(null);
const copied = ref(false);
let timer: ReturnType<typeof setInterval> | null = null;
let disposed = false;

const measuredCount = computed(
  () => widgets.value.filter((widget) => widget.value?.state === 'measured').length,
);
const unavailableCount = computed(
  () => widgets.value.filter((widget) => widget.value?.state === 'unavailable').length,
);
const providerCount = computed(
  () => new Set(widgets.value.map((widget) => widget.provider)).size,
);
const extensionCount = computed(
  () => widgets.value.filter((widget) => widget.source === 'extension').length,
);

async function fetchJson(url: string): Promise<unknown> {
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  return response.json();
}

async function loadCatalog(): Promise<void> {
  try {
    const catalog = (await fetchJson(CATALOG_URL)) as {
      host?: { version?: string };
      widgets?: WidgetDescriptor[];
    };
    widgets.value = catalog.widgets ?? [];
    hostVersion.value = catalog.host?.version ?? null;
    error.value = null;
  } catch (caught) {
    error.value = caught instanceof Error ? caught.message : 'widget catalog is unavailable';
  } finally {
    loading.value = false;
  }
}

async function loadSnapshot(): Promise<void> {
  const ids = widgets.value.map((widget) => widget.id);
  if (ids.length === 0) return;
  try {
    const snapshot = (await fetchJson(
      `${SNAPSHOT_URL}?ids=${encodeURIComponent(ids.join(','))}`,
    )) as WidgetSnapshot;
    const byId = new Map((snapshot.widgets ?? []).map((widget) => [widget.id, widget]));
    widgets.value = widgets.value.map((widget) => byId.get(widget.id) ?? widget);
    generatedAt.value = snapshot.generatedAt;
    error.value = null;
  } catch (caught) {
    error.value = caught instanceof Error ? caught.message : 'widget snapshot is unavailable';
  }
}

async function refresh(): Promise<void> {
  if (disposed) return;
  if (widgets.value.length === 0) await loadCatalog();
  await loadSnapshot();
}

function start(): void {
  void refresh();
  timer = setInterval(() => void refresh(), POLL_MS);
}

function stop(): void {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
}

function formatAge(ms: number | null): string {
  if (ms === null || ms <= 0) return '—';
  const age = Math.max(0, Date.now() - ms);
  if (age < 1_000) return 'now';
  if (age < 60_000) return `${Math.round(age / 1000)}s ago`;
  return `${Math.round(age / 60_000)}m ago`;
}

function displayValue(widget: WidgetDescriptor): string {
  const value = widget.value;
  if (value === undefined) return '—';
  if (value.messages.length > 0) return value.messages[0] ?? value.label;
  return value.label || '—';
}

function stateTone(widget: WidgetDescriptor): string {
  const state = widget.value?.state ?? 'unavailable';
  if (state === 'error') return 'bad';
  const attention = widget.value?.channels['lattice.attention.level']?.value;
  if (attention === 'critical') return 'bad';
  if (attention === 'warning') return 'warn';
  if (attention === 'notice') return 'dim';
  if (state === 'measured') return 'ok';
  if (state === 'estimated' || state === 'stale') return 'warn';
  return 'dim';
}

function channelValue(widget: WidgetDescriptor, channel: string): string {
  const entry = widget.value?.channels[channel];
  if (entry === undefined) return '—';
  if (Array.isArray(entry.value)) return `${entry.value.length} entries`;
  if (entry.value === null) return 'null';
  return `${String(entry.value)}${entry.unit ?? ''}`;
}

async function copyProfile(): Promise<void> {
  const profile = {
    schema: 'nai.widgets.profile.v1',
    widgets: widgets.value.map((widget) => ({
      widgetId: widget.id,
      presentation: widget.presentation[0] ?? 'metric',
      kind: 'info',
      density: 'full',
      width: widget.sizing.preferredWidth,
      visible: true,
    })),
    ticker: { mode: 'adaptive', speed: 'normal' },
  };
  try {
    await navigator.clipboard.writeText(JSON.stringify(profile, null, 2));
    copied.value = true;
    setTimeout(() => {
      copied.value = false;
    }, 1_500);
  } catch {
    copied.value = false;
  }
}

onMounted(start);
onBeforeUnmount(() => {
  disposed = true;
  stop();
});
</script>

<template>
  <section class="widget-fabric" aria-label="NAI Lattice widget fabric">
    <header class="fabric-head">
      <div class="fabric-head-main">
        <span class="eyebrow">WIDGET FABRIC · DECLARATIVE TOOLBAR DATA PLANE</span>
        <h1>Composable telemetry</h1>
        <p>
          Host-owned descriptors and typed live values. NAI OS composes them; this
          dashboard never renders the desktop toolbar.
        </p>
      </div>
      <div class="fabric-head-actions">
        <button type="button" class="action" @click="copyProfile">
          {{ copied ? 'COPIED' : 'COPY PROFILE' }}
        </button>
        <span class="fabric-age nai-numbers">{{ formatAge(generatedAt) }}</span>
      </div>
    </header>

    <div v-if="error !== null" class="fabric-notice" role="alert">
      {{ error }} — descriptors remain visible; live values may be stale.
    </div>

    <div class="fabric-stats">
      <article class="stat">
        <span class="stat-label">widgets</span>
        <strong class="stat-value nai-numbers">{{ widgets.length }}</strong>
      </article>
      <article class="stat">
        <span class="stat-label">measured</span>
        <strong class="stat-value nai-numbers">{{ measuredCount }}</strong>
      </article>
      <article class="stat">
        <span class="stat-label">unavailable</span>
        <strong class="stat-value nai-numbers">{{ unavailableCount }}</strong>
      </article>
      <article class="stat">
        <span class="stat-label">providers</span>
        <strong class="stat-value nai-numbers">{{ providerCount }}</strong>
      </article>
      <article class="stat">
        <span class="stat-label">extension</span>
        <strong class="stat-value nai-numbers">{{ extensionCount }}</strong>
      </article>
      <article class="stat">
        <span class="stat-label">host</span>
        <strong class="stat-value">{{ hostVersion ?? '—' }}</strong>
      </article>
    </div>

    <div v-if="loading && widgets.length === 0" class="fabric-empty">
      Reading the widget catalog from the fabric host…
    </div>
    <div v-else-if="widgets.length === 0" class="fabric-empty">
      The host returned no widget descriptors.
    </div>

    <div v-else class="fabric-grid">
      <article
        v-for="widget in widgets"
        :key="widget.id"
        class="widget-card"
        :data-tone="stateTone(widget)"
      >
        <header class="widget-card-head">
          <div class="widget-identity">
            <span class="widget-source">{{ widget.source }}</span>
            <h2>{{ widget.title }}</h2>
            <code>{{ widget.id }}</code>
          </div>
          <span class="widget-state" :data-tone="stateTone(widget)">
            {{ widget.value?.state ?? 'unknown' }}
          </span>
        </header>

        <p class="widget-description">{{ widget.description }}</p>

        <div class="widget-live">
          <strong class="widget-label">{{ displayValue(widget) }}</strong>
          <span class="widget-detail">{{ widget.value?.detail ?? widget.unavailableReason ?? '—' }}</span>
        </div>

        <div class="widget-tags">
          <span v-for="mode in widget.presentation" :key="mode" class="tag">{{ mode }}</span>
          <span class="tag tag--category">{{ widget.category }}</span>
          <span class="tag tag--provider">{{ widget.provider }}</span>
        </div>

        <dl class="widget-channels">
          <div v-for="channel in widget.channels" :key="channel" class="widget-channel">
            <dt :title="widget.value?.channels[channel]?.detail ?? ''">{{ channel }}</dt>
            <dd class="nai-numbers">{{ channelValue(widget, channel) }}</dd>
          </div>
        </dl>

        <ul v-if="widget.value && widget.value.messages.length > 0" class="widget-messages">
          <li v-for="message in widget.value.messages" :key="message">{{ message }}</li>
        </ul>

        <footer class="widget-card-foot">
          <span>{{ widget.value?.source ?? 'no sample source' }}</span>
          <span class="nai-numbers">{{ formatAge(widget.value?.sampledAt ?? null) }}</span>
        </footer>
      </article>
    </div>
  </section>
</template>

<style scoped>
.widget-fabric {
  display: flex;
  flex-direction: column;
  min-height: 100%;
  background: var(--nai-panel-2);
  color: var(--nai-fg);
  font-size: var(--nai-font-size-sm);
}

.fabric-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--nai-space-4);
  padding: var(--nai-space-4) var(--nai-space-5);
  border-bottom: var(--nai-hairline, 1px) solid var(--nai-line);
  background: var(--nai-panel);
}

.fabric-head-main {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.eyebrow {
  color: var(--nai-accent);
  font-size: var(--nai-font-size-xs);
  letter-spacing: 0.08em;
}

.fabric-head h1 {
  margin: 0;
  font-size: calc(var(--nai-font-size) * 1.25);
  font-weight: 600;
}

.fabric-head p {
  margin: 0;
  max-width: 72ch;
  color: var(--nai-muted);
}

.fabric-head-actions {
  display: flex;
  align-items: center;
  gap: var(--nai-space-3);
}

.action {
  padding: 4px 10px;
  border: var(--nai-hairline, 1px) solid var(--nai-line-strong);
  background: transparent;
  color: var(--nai-fg-soft);
  font: inherit;
  cursor: pointer;
}

.action:hover {
  border-color: var(--nai-accent);
  color: var(--nai-accent);
}

.fabric-age {
  color: var(--nai-muted);
  font-size: var(--nai-font-size-xs);
}

.fabric-notice {
  margin: var(--nai-space-3) var(--nai-space-5) 0;
  padding: var(--nai-space-3);
  border: var(--nai-hairline, 1px) solid var(--nai-bad);
  color: var(--nai-bad);
  background: color-mix(in srgb, var(--nai-bad) 8%, transparent);
}

.fabric-stats {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(110px, 1fr));
  gap: var(--nai-space-3);
  padding: var(--nai-space-4) var(--nai-space-5);
}

.stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: var(--nai-space-3);
  border: var(--nai-hairline, 1px) solid var(--nai-line);
  background: var(--nai-panel);
}

.stat-label {
  color: var(--nai-muted);
  font-size: var(--nai-font-size-xs);
  text-transform: uppercase;
  letter-spacing: 0.06em;
}

.stat-value {
  font-size: calc(var(--nai-font-size) * 1.1);
}

.fabric-empty {
  margin: var(--nai-space-4) var(--nai-space-5);
  padding: var(--nai-space-4);
  border: var(--nai-hairline, 1px) dashed var(--nai-line-strong);
  color: var(--nai-muted);
}

.fabric-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: var(--nai-space-3);
  padding: 0 var(--nai-space-5) var(--nai-space-5);
}

.widget-card {
  display: flex;
  flex-direction: column;
  gap: var(--nai-space-3);
  padding: var(--nai-space-3);
  border: var(--nai-hairline, 1px) solid var(--nai-line);
  border-left: 2px solid var(--nai-accent);
  background: var(--nai-panel);
}

.widget-card[data-tone='dim'] {
  border-left-color: var(--nai-dim);
}

.widget-card[data-tone='warn'] {
  border-left-color: var(--nai-warn);
}

.widget-card[data-tone='bad'] {
  border-left-color: var(--nai-bad);
}

.widget-card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--nai-space-2);
}

.widget-identity {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.widget-source {
  color: var(--nai-dim);
  font-size: var(--nai-font-size-xs);
  text-transform: uppercase;
  letter-spacing: 0.06em;
}

.widget-identity h2 {
  margin: 0;
  font-size: var(--nai-font-size);
  font-weight: 600;
}

.widget-identity code {
  color: var(--nai-muted);
  font-size: var(--nai-font-size-xs);
  overflow-wrap: anywhere;
}

.widget-state {
  padding: 2px 6px;
  border: var(--nai-hairline, 1px) solid var(--nai-line-strong);
  color: var(--nai-muted);
  font-size: var(--nai-font-size-xs);
  text-transform: uppercase;
  white-space: nowrap;
}

.widget-state[data-tone='ok'] {
  border-color: var(--nai-ok);
  color: var(--nai-ok);
}

.widget-state[data-tone='warn'] {
  border-color: var(--nai-warn);
  color: var(--nai-warn);
}

.widget-state[data-tone='bad'] {
  border-color: var(--nai-bad);
  color: var(--nai-bad);
}

.widget-description {
  margin: 0;
  color: var(--nai-muted);
}

.widget-live {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: var(--nai-space-2) 0;
  border-top: var(--nai-hairline, 1px) solid var(--nai-line);
  border-bottom: var(--nai-hairline, 1px) solid var(--nai-line);
}

.widget-label {
  font-size: calc(var(--nai-font-size) * 1.2);
  font-weight: 600;
  overflow-wrap: anywhere;
}

.widget-detail {
  color: var(--nai-muted);
  font-size: var(--nai-font-size-xs);
  overflow-wrap: anywhere;
}

.widget-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.tag {
  padding: 1px 5px;
  border: var(--nai-hairline, 1px) solid var(--nai-line-strong);
  color: var(--nai-fg-soft);
  font-size: var(--nai-font-size-xs);
}

.tag--category {
  color: var(--nai-accent);
  border-color: var(--nai-accent);
}

.tag--provider {
  color: var(--nai-muted);
}

.widget-channels {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
}

.widget-channel {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--nai-space-2);
}

.widget-channel dt {
  color: var(--nai-muted);
  font-size: var(--nai-font-size-xs);
  overflow-wrap: anywhere;
}

.widget-channel dd {
  margin: 0;
  color: var(--nai-fg-soft);
  font-size: var(--nai-font-size-xs);
  text-align: right;
}

.widget-messages {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding-left: 1.1em;
  color: var(--nai-fg-soft);
  font-size: var(--nai-font-size-xs);
}

.widget-card-foot {
  display: flex;
  justify-content: space-between;
  gap: var(--nai-space-2);
  margin-top: auto;
  padding-top: var(--nai-space-2);
  border-top: var(--nai-hairline, 1px) solid var(--nai-line);
  color: var(--nai-dim);
  font-size: var(--nai-font-size-xs);
  overflow-wrap: anywhere;
}
</style>
