<script setup lang="ts">
import {
  computed,
  inject,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
} from 'vue';
import { APP_CONTEXT_KEY } from '../app-context';
import TickerSettings from '../ticker/TickerSettings.vue';
import { useTickerConfig, useTickerRuntime } from '../ticker/useTickerConfig';
import { formatAge, formatBytes, formatClock, formatCount, formatUptime } from '../ui/format';
import { parseDeepLinks } from './deeplinks';
import { useNow } from './useNow';
import type { WorkspaceAction } from './workspace-actions';
import type { WorkspacePreset } from '../workspace/presets';
import { LATTICE_VERSION } from '../version';
import { isModuleType } from '../workspace/schema';

withDefaults(
  defineProps<{
    /** Active workspace preset; the observability layout is canonical. */
    preset?: WorkspacePreset;
  }>(),
  { preset: 'saigon' },
);

interface ShellEmits {
  action: [action: WorkspaceAction];
  catalog: [];
  appearance: [];
  preset: [preset: WorkspacePreset];
}

const emit = defineEmits<ShellEmits>();

const context = inject(APP_CONTEXT_KEY);
if (context === undefined) throw new Error('shell context is missing');

/**
 * NAI OS owns native windows in embed mode, so a same-origin Dockview popout is
 * not offered there. The dashboard page keeps it. App also omits the whole
 * chrome in embed, but this guard keeps the contract local to the controls.
 */
const embed =
  typeof window === 'undefined' ? false : parseDeepLinks(window.location.search).embed;

/** RESET discards the saved layout, so it takes an explicit second step. */
const resetArmed = ref(false);
const resetButton = ref<HTMLButtonElement | null>(null);
const confirmButton = ref<HTMLButtonElement | null>(null);
let resetTimer: ReturnType<typeof setTimeout> | null = null;

/** Ticker settings popover + global pause control. */
const tickerOpen = ref(false);
const tickerControl = ref<HTMLElement | null>(null);
const tickerConfig = useTickerConfig();
const tickerRuntime = useTickerRuntime();
const tickerStatus = computed(() => {
  if (!tickerConfig.value.enabled) return 'OFF';
  return tickerRuntime.value.paused ? 'PAUSED' : 'ON';
});
const tickerTone = computed(() => {
  if (!tickerConfig.value.enabled) return 'muted';
  return tickerRuntime.value.paused ? 'warn' : 'ok';
});

/** Secondary workspace commands live in one contextual menu, not the header. */
const workspaceMenuOpen = ref(false);
const workspaceMenu = ref<HTMLElement | null>(null);
const workspaceTrigger = ref<HTMLButtonElement | null>(null);
const workspaceMenuStyle = ref<Record<string, string>>({});

function toggleWorkspaceMenu(): void {
  workspaceMenuOpen.value = !workspaceMenuOpen.value;
  if (workspaceMenuOpen.value) {
    cancelReset(false);
    const rect = workspaceTrigger.value?.getBoundingClientRect();
    if (rect !== undefined) {
      workspaceMenuStyle.value = {
        top: `${Math.round(rect.bottom + 6)}px`,
        right: `${Math.max(8, Math.round(window.innerWidth - rect.right))}px`,
      };
    }
  }
}

function closeWorkspaceMenu(): void {
  workspaceMenuOpen.value = false;
}

function requestActionFromMenu(action: WorkspaceAction): void {
  closeWorkspaceMenu();
  requestAction(action);
}

function toggleTickerSettings(): void {
  tickerOpen.value = !tickerOpen.value;
}

function closeTickerSettings(): void {
  tickerOpen.value = false;
}

function onDocumentPointerDown(event: PointerEvent): void {
  const target = event.target;
  if (
    tickerOpen.value &&
    !(target instanceof Node && tickerControl.value?.contains(target) === true)
  ) {
    closeTickerSettings();
  }
  if (
    workspaceMenuOpen.value &&
    !(target instanceof Node && workspaceMenu.value?.contains(target) === true) &&
    !(target instanceof Node && workspaceTrigger.value?.contains(target) === true)
  ) {
    closeWorkspaceMenu();
  }
}

function clearResetTimer(): void {
  if (resetTimer !== null) {
    clearTimeout(resetTimer);
    resetTimer = null;
  }
}

function armReset(): void {
  resetArmed.value = true;
  clearResetTimer();
  // The armed RESET button is replaced, so move focus to the explicit choice.
  void nextTick(() => confirmButton.value?.focus());
  resetTimer = setTimeout(() => {
    resetTimer = null;
    cancelReset();
  }, 8000);
}

function cancelReset(restoreFocus = true): void {
  clearResetTimer();
  if (resetArmed.value) {
    resetArmed.value = false;
    if (restoreFocus) void nextTick(() => resetButton.value?.focus());
  }
}

function confirmReset(): void {
  cancelReset(false);
  emit('action', 'reset');
}

function requestAction(action: WorkspaceAction): void {
  cancelReset(false);
  emit('action', action);
}

function onKeydown(event: KeyboardEvent): void {
  if (event.altKey && !event.ctrlKey && !event.metaKey) {
    const key = event.key.toLowerCase();
    if (key === 'm') {
      event.preventDefault();
      emit('catalog');
    } else if (key === 'l') {
      event.preventDefault();
      emit('appearance');
    }
  }
  if (event.key === 'Escape' && resetArmed.value) cancelReset();
  if (event.key === 'Escape' && tickerOpen.value) closeTickerSettings();
  if (event.key === 'Escape' && workspaceMenuOpen.value) {
    closeWorkspaceMenu();
    workspaceTrigger.value?.focus();
  }
}

onMounted(() => {
  if (typeof window !== 'undefined') {
    window.addEventListener('keydown', onKeydown);
    window.addEventListener('pointerdown', onDocumentPointerDown, true);
  }
});

onBeforeUnmount(() => {
  clearResetTimer();
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', onKeydown);
    window.removeEventListener('pointerdown', onDocumentPointerDown, true);
  }
});

const now = useNow();
const summaryRef = context.summary.summary;
const summaryError = context.summary.error;
const stale = context.summary.stale;
const lastFetchedAt = context.summary.lastFetchedAt;
const connection = context.feed.connection;
const cursor = context.feed.cursor;
const lastEventAt = context.feed.lastEventAt;
const fdc3Status = context.interop.status;
const fdc3Detail = context.interop.detail;
const agentName = context.interop.agentName;
const fdc3Channel = context.interop.channel;
const fdc3ChannelMode = context.interop.channelMode;

const connectionLabel = computed(() => {
  switch (connection.value) {
    case 'live':
      return 'LIVE';
    case 'connecting':
      return 'CONNECTING';
    case 'retrying':
      return 'RETRYING';
    case 'offline':
      return 'OFFLINE';
    default:
      return 'STREAM ERROR';
  }
});

const connectionTone = computed(() => {
  switch (connection.value) {
    case 'live':
      return 'ok';
    case 'connecting':
    case 'retrying':
      return 'warn';
    default:
      return 'bad';
  }
});

const connectionAge = computed(() => formatAge(lastEventAt.value, now.value));
const cursorLabel = computed(() => formatCount(cursor.value));
const clockLabel = computed(() => formatClock(now.value));

const fdc3Label = computed(() => {
  switch (fdc3Status.value) {
    case 'ready': {
      const channel =
        fdc3Channel.value !== null
          ? `#${fdc3Channel.value}`
          : fdc3ChannelMode.value === 'default'
            ? 'default channel'
            : 'channel unknown';
      return `FDC3 EXTERNAL: ${agentName.value ?? 'ready'} · ${channel}`;
    }
    case 'unavailable':
      return 'FDC3 EXTERNAL: none';
    case 'error':
      return 'FDC3 EXTERNAL: error';
    default:
      return 'FDC3 EXTERNAL: discovering…';
  }
});

const fdc3Tone = computed(() => {
  switch (fdc3Status.value) {
    case 'ready':
      return 'ok';
    case 'unavailable':
      return 'muted';
    case 'error':
      return 'bad';
    default:
      return 'warn';
  }
});

const fdc3Title = computed(() => {
  const detail = fdc3Detail.value ?? 'external FDC3 desktop agent unavailable';
  return fdc3Status.value === 'ready'
    ? `${detail} · external desktop agent`
    : `${detail} · built-in Lattice gateway remains active for host-approved apps`;
});

// The local hub is the supported FDC3-shaped app directory/context/intent bus
// for Lattice modules. It is intentionally distinct from an optional external
// OpenFin/desktop agent, so both states are reported honestly.
const localHubApps = computed(() => {
  const catalog = context.extensions;
  if (catalog === undefined) return 0;
  // Explicit dependencies: built-ins are static, extensions arrive async.
  return catalog.builtins.value.length + catalog.extensions.value.length;
});
const localHubLabel = computed(() => `FDC3 LOCAL: ${localHubApps.value} apps`);
const localHubTitle = computed(
  () =>
    `Local desktop-agent hub: ${localHubApps.value} apps · typed contexts, intents and the shared investigation window. External FDC3 remains optional.`,
);

interface Kpi {
  id: string;
  label: string;
  value: string;
  tone: 'default' | 'ok' | 'warn' | 'bad';
  title: string;
}

const kpis = computed<Kpi[]>(() => {
  const s = summaryRef.value;
  const stream = s?.stream ?? null;
  const componentCount = s === null ? null : Object.keys(s.components).length;
  const activeStreams =
    stream === null
      ? null
      : stream.activeSseClients !== null || stream.maxSseClients !== null
        ? `${stream.activeSseClients ?? '—'}/${stream.maxSseClients ?? '—'}`
        : null;
  const errors = s?.errors ?? null;
  const storage = s?.storage ?? null;
  const storagePressure = storage?.pressure ?? 'unknown';
  const storageTone: Kpi['tone'] =
    storagePressure === 'critical' ? 'bad' : storagePressure === 'elevated' ? 'warn' : 'default';
  return [
    {
      id: 'lines',
      label: 'Live Log Lines',
      value: formatCount(s?.window ?? null),
      tone: 'default',
      title: 'Records measured in the host summary window',
    },
    {
      id: 'errors',
      label: 'Warn/Error records',
      value: formatCount(errors),
      tone: errors !== null && errors > 0 ? 'warn' : 'default',
      title: 'Warn and error log records in the bounded summary window (volume, not open findings)',
    },
    {
      id: 'storage',
      label: 'Storage',
      value: storage === null ? '—' : storagePressure.toUpperCase(),
      tone: storage === null ? 'default' : storageTone,
      title:
        storage === null
          ? 'This host does not expose summary.storage'
          : storage.usedBytes !== null && storage.budgetBytes !== null
            ? `Storage pressure ${storagePressure} · ${formatBytes(storage.usedBytes)} used of ${formatBytes(storage.budgetBytes)} headroom budget · open the Storage panel for the measured cause`
            : `Storage pressure ${storagePressure} · open the Storage panel for the measured cause`,
    },
    {
      id: 'traces',
      label: 'Distinct TraceID',
      value: formatCount(s?.distinctTraceIds ?? null),
      tone: 'default',
      title: 'Distinct non-empty trace ids in the summary window',
    },
    {
      id: 'components',
      label: 'Components',
      value: formatCount(componentCount),
      tone: 'default',
      title: 'Components with activity in the summary window',
    },
    {
      id: 'pushes',
      label: 'SSE Pushes',
      value: formatCount(stream?.pushTotal ?? null),
      tone: 'default',
      title: 'Measured successful stream pushes, not UI ticks',
    },
    {
      id: 'streams',
      label: 'Active Streams',
      value: activeStreams ?? '—',
      tone:
        stream !== null &&
        stream.activeSseClients !== null &&
        stream.maxSseClients !== null &&
        stream.activeSseClients >= stream.maxSseClients
          ? 'warn'
          : 'default',
      title: 'Active / maximum SSE clients',
    },
  ];
});

const healthState = computed(() => summaryRef.value?.health?.state ?? null);
const healthTone = computed(() => {
  const state = (healthState.value ?? '').toLowerCase();
  if (state === 'healthy' || state === 'ok') return 'ok';
  if (state === 'degraded' || state === 'draining' || state === 'starting') return 'warn';
  if (state === 'unhealthy' || state === 'error' || state === 'failed') return 'bad';
  return 'muted';
});
const healthUptime = computed(() => formatUptime(summaryRef.value?.health?.uptimeMs ?? null));
const summaryAge = computed(() => formatAge(lastFetchedAt.value, now.value));

/** Canonical attention: the same verdict the toolbar widget and tabs read. */
const attention = computed(() => summaryRef.value?.attention ?? null);
const attentionFinding = computed(() => attention.value?.findings[0] ?? null);
const attentionTone = computed<'bad' | 'warn' | 'muted'>(() => {
  switch (attention.value?.level) {
    case 'critical':
      return 'bad';
    case 'warning':
      return 'warn';
    case 'notice':
      return 'muted';
    default:
      return 'muted';
  }
});
const attentionLabel = computed(() => {
  const info = attention.value;
  if (info === null) return '';
  const headline = info.headline ?? info.level;
  const extra =
    info.counts.critical + info.counts.warning + info.counts.notice > 1
      ? ` · +${info.counts.critical + info.counts.warning + info.counts.notice - 1}`
      : '';
  return `${headline}${extra}`;
});
const attentionTitle = computed(() => {
  const info = attention.value;
  if (info === null) return '';
  const finding = attentionFinding.value;
  const detail = finding?.detail ? `${finding.detail} ` : '';
  const counts = `${info.counts.critical} critical · ${info.counts.warning} warning · ${info.counts.notice} notice`;
  return `${detail}(${counts})`;
});
const attentionVisible = computed(
  () => attention.value !== null && attention.value.level !== 'ok',
);

/** Host version first; the dashboard bundle version is the honest fallback. */
const versionLabel = computed(() =>
  summaryRef.value?.version?.host ? `v${summaryRef.value.version.host}` : `ui ${LATTICE_VERSION}`,
);
const versionTitle = computed(() => {
  const version = summaryRef.value?.version;
  if (version === null || version === undefined) {
    return `Dashboard ${LATTICE_VERSION} · host version not measured`;
  }
  const parts = [
    `Host ${version.host ?? 'unknown'}`,
    `dashboard ${version.dashboard ?? LATTICE_VERSION}`,
    version.protocolMin !== null && version.protocolMax !== null
      ? `protocol ${version.protocolMin}–${version.protocolMax}`
      : null,
    version.storageSchema !== null ? `storage schema ${version.storageSchema}` : null,
  ];
  return parts.filter((part): part is string => part !== null).join(' · ');
});

function openAttention(): void {
  const panel = attentionFinding.value?.panel;
  if (panel !== undefined && isModuleType(panel)) {
    context?.investigation.requestPanel(panel);
  }
}
</script>

<template>
  <header class="shell-header" role="banner">
    <div class="brand">
      <img
        class="brand-mark"
        src="/lattice/icon"
        width="26"
        height="26"
        alt=""
        aria-hidden="true"
        draggable="false"
      />
      <div class="brand-text">
        <div class="brand-line">
          <h1>NAI LATTICE</h1>
          <span class="brand-version nai-numbers" :title="versionTitle">{{ versionLabel }}</span>
        </div>
        <span class="brand-sub">OBSERVABILITY TERMINAL</span>
      </div>
    </div>

    <div class="header-field header-field--namespace">
      <span class="header-label">namespace</span>
      <span class="header-value nai-mono">observability.log.v1</span>
    </div>

    <div class="header-field header-field--clock">
      <span class="header-label">clock</span>
      <time class="header-value nai-numbers" :datetime="new Date(now).toISOString()">{{ clockLabel }}</time>
    </div>

    <div class="header-field header-field--health">
      <span class="header-label">health</span>
      <span class="header-value" :class="`tone--${healthTone}`">
        {{ healthState ?? 'unknown' }}
        <span class="muted">· up {{ healthUptime }}</span>
      </span>
    </div>

    <button
      v-if="attentionVisible"
      type="button"
      class="status-chip attention-chip"
      :class="`tone--${attentionTone}`"
      :title="attentionTitle"
      :aria-label="`Attention: ${attentionLabel}. Open the panel that owns the worst measured condition.`"
      @click="openAttention"
    >
      ATTENTION <strong>{{ attentionLabel }}</strong>
    </button>

    <div class="header-spacer" />

    <span class="status-chip" :class="`tone--${fdc3Tone}`" :title="fdc3Title">{{ fdc3Label }}</span>
    <span v-if="localHubApps > 0" class="status-chip tone--ok" :title="localHubTitle">{{ localHubLabel }}</span>

    <span class="status-chip connection" :class="`tone--${connectionTone}`">
      <span class="dot" aria-hidden="true"></span>
      <span role="status" aria-live="polite">{{ connectionLabel }}</span>
      <span class="muted" aria-hidden="true">· {{ connectionAge }}</span>
    </span>

    <div ref="tickerControl" class="ticker-control">
      <button
        type="button"
        class="status-chip ticker-chip"
        :class="`tone--${tickerTone}`"
        :aria-expanded="tickerOpen"
        aria-haspopup="dialog"
        title="Ticker presentation engine: open settings. Alt+Shift+P pauses or resumes all fields."
        @click="toggleTickerSettings"
      >
        TICKERS <strong>{{ tickerStatus }}</strong>
      </button>
      <TickerSettings v-if="tickerOpen" @close="closeTickerSettings" />
    </div>

    <span class="header-field cursor-field">
      <span class="header-label">cursor</span>
      <span class="header-value nai-numbers">{{ cursorLabel }}</span>
    </span>

    <nav class="workspace-actions" aria-label="Workspace layout actions">
      <button
        type="button"
        class="modules-action"
        title="Open the installed analytical module catalog. Drag a module onto a tab or pane edge to compose the workspace."
        aria-label="Open the module catalog"
        aria-keyshortcuts="Alt+M"
        @click="emit('catalog')"
      >
        <svg class="action-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <rect x="2" y="2" width="5" height="5" rx="0.5" />
          <rect x="9" y="2" width="5" height="5" rx="0.5" />
          <rect x="2" y="9" width="5" height="5" rx="0.5" />
          <rect x="9" y="9" width="5" height="5" rx="0.5" />
        </svg>
        MODULES
      </button>
      <button
        type="button"
        class="layout-action"
        title="Open Layout & Appearance: theme, Dockview geometry, presets and named layouts"
        aria-label="Open layout and appearance"
        aria-keyshortcuts="Alt+L"
        @click="emit('appearance')"
      >
        <svg class="action-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <rect x="2" y="3" width="12" height="10" rx="0.5" />
          <path d="M6 3v10M6 8h8" />
        </svg>
        LAYOUT
      </button>

      <div class="workspace-menu-wrap">
        <button
          ref="workspaceTrigger"
          type="button"
          class="workspace-menu-trigger"
          :aria-expanded="workspaceMenuOpen"
          aria-haspopup="menu"
          title="Contextual workspace commands for the active module"
          @click="toggleWorkspaceMenu"
        >
          WORKSPACE <span aria-hidden="true">⋯</span>
        </button>
        <Teleport to="body">
        <div
          v-if="workspaceMenuOpen"
          ref="workspaceMenu"
          class="workspace-menu"
          :style="workspaceMenuStyle"
          role="menu"
          aria-label="Workspace commands"
        >
          <button type="button" role="menuitem" title="Float the active module inside the dashboard window" @click="requestActionFromMenu('float')">
            FLOAT ACTIVE
          </button>
          <button
            v-if="!embed"
            type="button"
            role="menuitem"
            title="Detach the active module into a same-origin popout window (opt-in)"
            @click="requestActionFromMenu('pop')"
          >
            POP OUT ACTIVE
          </button>
          <button type="button" role="menuitem" title="Maximize or restore the active group" @click="requestActionFromMenu('maximize')">
            MAXIMIZE / RESTORE
          </button>
          <button type="button" role="menuitem" title="Duplicate the active module as a new instance" @click="requestActionFromMenu('duplicate')">
            DUPLICATE ACTIVE
          </button>
          <div class="workspace-menu__divider" role="separator" />
          <template v-if="!resetArmed">
            <button
              ref="resetButton"
              type="button"
              role="menuitem"
              class="workspace-menu__danger"
              title="Restore the canonical workspace layout (asks for confirmation)"
              aria-label="Reset workspace layout"
              @click="armReset"
            >
              RESET LAYOUT
            </button>
          </template>
          <template v-else>
            <span class="reset-confirm" role="alert" aria-live="assertive">
              Discard layout?
            </span>
            <button
              ref="confirmButton"
              type="button"
              role="menuitem"
              class="reset-confirm__yes"
              title="Confirm: discard the saved layout and restore the canonical workspace"
              aria-label="Confirm reset workspace layout"
              @click="confirmReset"
            >
              CONFIRM
            </button>
            <button
              type="button"
              role="menuitem"
              title="Keep the current workspace layout"
              aria-label="Cancel workspace reset"
              @click="cancelReset()"
            >
              CANCEL
            </button>
          </template>
        </div>
        </Teleport>
      </div>

      <div class="preset-switch" role="group" aria-label="Workspace preset">
        <button
          type="button"
          class="preset-button"
          :class="{ 'preset-button--active': preset === 'saigon' }"
          :aria-pressed="preset === 'saigon'"
          title="Observability workspace: stream, traces, topology, health and storage"
          @click="emit('preset', 'saigon')"
        >
          LATTICE
        </button>
        <button
          type="button"
          class="preset-button"
          :class="{ 'preset-button--active': preset === 'markets' }"
          :aria-pressed="preset === 'markets'"
          title="Optional Markets workspace: linked watchlist, chart, company, news and N-Pilot research"
          @click="emit('preset', 'markets')"
        >
          MARKETS
        </button>
      </div>
    </nav>
  </header>

  <section v-if="preset !== 'markets'" class="kpi-ribbon" aria-label="Telemetry counters">
    <article
      v-for="kpi in kpis"
      :key="kpi.id"
      class="kpi"
      :class="`kpi--${kpi.tone}`"
      :title="kpi.title"
    >
      <span class="kpi-label">{{ kpi.label }}</span>
      <span class="kpi-value nai-numbers">{{ kpi.value }}</span>
    </article>
    <div class="kpi-meta">
      <span>summary {{ summaryAge }}</span>
      <span v-if="stale" class="tone--warn">stale · last measured values retained</span>
      <span v-else-if="summaryError !== null" class="tone--bad" :title="summaryError">
        summary unavailable
      </span>
      <span v-else>host measured</span>
    </div>
  </section>
</template>

<style scoped>
.shell-header {
  display: flex;
  align-items: center;
  gap: var(--nai-space-5);
  height: var(--nai-header-h);
  padding: 0 var(--nai-space-5);
  border-bottom: var(--nai-hairline) solid var(--nai-line);
  background: var(--nai-header-bg);
  flex: 0 0 auto;
  overflow: hidden;
}

.brand {
  display: flex;
  align-items: center;
  gap: var(--nai-space-4);
  flex: 0 0 auto;
}

.brand-mark {
  display: block;
  width: 26px;
  height: 26px;
  flex: 0 0 auto;
  object-fit: contain;
  image-rendering: auto;
}

.brand-text {
  display: flex;
  flex-direction: column;
  line-height: 1.1;
}

.brand-line {
  display: flex;
  align-items: baseline;
  gap: var(--nai-space-3);
}

.brand-version {
  padding: 1px 5px;
  border: var(--nai-hairline) solid var(--nai-line);
  border-radius: 2px;
  background: var(--nai-panel-2);
  color: var(--nai-dim);
  font-size: 8px;
  letter-spacing: 0.6px;
  line-height: 1.2;
  white-space: nowrap;
}

.brand h1 {
  font-size: 13px;
  letter-spacing: 1.6px;
  color: var(--nai-accent);
  text-shadow: var(--nai-accent-glow);
  font-weight: 700;
}

.brand-sub {
  font-size: 9px;
  letter-spacing: 1.2px;
  color: var(--nai-dim);
}

.header-field {
  display: flex;
  align-items: baseline;
  gap: var(--nai-space-3);
  min-width: 0;
  flex: 0 1 auto;
  overflow: hidden;
}

.header-label {
  flex: 0 0 auto;
  color: var(--nai-dim);
  font-size: var(--nai-font-size-xs);
  text-transform: uppercase;
  letter-spacing: 0.6px;
  white-space: nowrap;
}

.header-value {
  min-width: 0;
  overflow: hidden;
  color: var(--nai-fg);
  font-size: var(--nai-font-size-sm);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.header-spacer {
  flex: 1 1 auto;
}

.status-chip {
  display: inline-flex;
  align-items: center;
  gap: var(--nai-space-3);
  height: 20px;
  padding: 0 var(--nai-space-4);
  border: var(--nai-hairline) solid var(--nai-line);
  background: var(--nai-panel-2);
  font-size: var(--nai-font-size-xs);
  text-transform: uppercase;
  letter-spacing: 0.5px;
  white-space: nowrap;
  flex: 0 0 auto;
}

.connection .dot {
  width: 6px;
  height: 6px;
  background: currentColor;
  box-shadow: 0 0 8px currentColor;
}

.ticker-control {
  position: relative;
  display: inline-flex;
  flex: 0 0 auto;
}

.ticker-chip {
  cursor: pointer;
  color: var(--nai-muted);
  border-color: var(--nai-line-strong);
}

.ticker-chip strong {
  font-weight: 400;
  letter-spacing: 0.5px;
}

.ticker-chip.tone--ok strong {
  color: var(--nai-ok);
}

.ticker-chip.tone--warn strong {
  color: var(--nai-warn);
}

.ticker-chip.tone--muted strong {
  color: var(--nai-dim);
}

.ticker-chip:hover {
  border-color: var(--nai-accent);
  background: var(--nai-hover);
}

.attention-chip {
  cursor: pointer;
}

.attention-chip strong {
  font-weight: 600;
}

.attention-chip.tone--bad {
  border-color: var(--nai-bad);
}

.attention-chip.tone--warn {
  border-color: var(--nai-warn);
}

.attention-chip:hover {
  background: var(--nai-hover);
}

.cursor-field {
  flex: 0 0 auto;
}

.workspace-actions {
  display: flex;
  align-items: center;
  gap: var(--nai-space-2);
  flex: 0 0 auto;
}

.workspace-actions button {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 9px;
  background: transparent;
  border: var(--nai-hairline) solid var(--nai-line-strong);
  border-radius: var(--nai-tab-radius);
  color: var(--nai-muted);
  font-family: var(--nai-font-ui);
  font-size: 9px;
  font-weight: 600;
  letter-spacing: 0.55px;
  text-transform: uppercase;
  transition:
    color var(--nai-motion-hover) var(--nai-ease-out),
    border-color var(--nai-motion-hover) var(--nai-ease-out),
    background-color var(--nai-motion-hover) var(--nai-ease-out),
    transform var(--nai-motion-press) var(--nai-ease-out);
}

.workspace-actions button:active {
  transform: translateY(1px);
}

.preset-switch {
  display: inline-flex;
  align-items: stretch;
  height: 20px;
  margin-left: var(--nai-space-2);
  border: 1px solid var(--nai-line-strong);
}

.preset-button {
  height: 100% !important;
  padding: 0 var(--nai-space-3) !important;
  border: 0 !important;
  background: transparent !important;
  color: var(--nai-dim) !important;
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
  letter-spacing: 0.4px;
}

.preset-button + .preset-button {
  border-left: 1px solid var(--nai-line) !important;
}

.preset-button--active {
  background: var(--nai-selected) !important;
  color: var(--nai-accent-strong) !important;
}

.preset-button:hover {
  color: var(--nai-accent) !important;
}

.workspace-actions button:hover {
  color: var(--nai-accent);
  border-color: var(--nai-accent);
  background: var(--nai-hover);
}

.action-icon {
  width: 12px;
  height: 12px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.25;
  stroke-linejoin: round;
  flex: 0 0 auto;
}

.modules-action {
  border-color: var(--nai-module-hive) !important;
  background: var(--nai-module-hive) !important;
  color: #171307 !important;
  box-shadow: inset 0 1px rgba(255, 255, 255, 0.28);
}

.modules-action .action-icon {
  fill: currentColor;
  stroke: none;
}

.modules-action:hover {
  background: var(--nai-module-hive-surface) !important;
  color: var(--nai-module-hive) !important;
  border-color: var(--nai-module-hive) !important;
}

.layout-action {
  border-color: color-mix(in srgb, var(--nai-module-host) 58%, var(--nai-line-strong)) !important;
  background: var(--nai-module-host-surface) !important;
  color: var(--nai-module-host) !important;
}

.layout-action:hover {
  background: color-mix(in srgb, var(--nai-module-host) 20%, transparent) !important;
  color: var(--nai-fg) !important;
}

.workspace-menu-wrap {
  position: relative;
}

.workspace-menu-trigger {
  color: var(--nai-dim) !important;
}

.workspace-menu {
  position: fixed;
  z-index: 120;
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 190px;
  padding: 4px;
  border: 1px solid var(--nai-line-strong);
  border-top: 2px solid var(--nai-module-hive);
  border-radius: var(--nai-tab-radius);
  background: var(--nai-panel);
  box-shadow: var(--nai-shadow);
  animation: menu-in var(--nai-motion-overlay) var(--nai-ease-out);
}

.workspace-menu button {
  justify-content: flex-start;
  width: 100%;
  height: 24px;
  padding: 0 8px;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--nai-muted);
  font-family: var(--nai-font-ui);
  font-size: 9px;
  font-weight: 500;
  letter-spacing: 0.35px;
  text-align: left;
  text-transform: none;
}

.workspace-menu button:hover {
  background: var(--nai-hover);
  color: var(--nai-fg);
}

.workspace-menu__divider {
  height: 1px;
  margin: 3px 0;
  background: var(--nai-line);
}

.workspace-menu .workspace-menu__danger {
  color: var(--nai-bad);
}

.workspace-menu .workspace-menu__danger:hover {
  background: color-mix(in srgb, var(--nai-bad) 10%, transparent);
  color: var(--nai-bad);
}

.reset-confirm {
  display: flex;
  align-items: center;
  min-height: 24px;
  padding: 0 8px;
  color: var(--nai-warn);
  font-family: var(--nai-font-ui);
  font-size: 9px;
  letter-spacing: 0.35px;
  white-space: nowrap;
}

.workspace-menu .reset-confirm__yes {
  border: 1px solid var(--nai-warn);
  color: var(--nai-warn);
}

.workspace-menu .reset-confirm__yes:hover {
  border-color: var(--nai-bad);
  color: var(--nai-bad);
  background: rgba(239, 83, 104, 0.1);
}

@keyframes menu-in {
  from {
    opacity: 0;
    transform: translateY(-4px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.kpi-ribbon {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: var(--nai-space-4);
  padding: var(--nai-space-4) var(--nai-space-5) var(--nai-space-3);
  border-bottom: var(--nai-hairline) solid var(--nai-line);
  background: var(--nai-bg);
  flex: 0 0 auto;
}

.kpi {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
  padding: var(--nai-space-3) var(--nai-space-4) var(--nai-space-4);
  border: var(--nai-hairline) solid var(--nai-kpi-border);
  border-radius: 0;
  background: linear-gradient(125deg, var(--nai-panel) 0%, var(--nai-kpi-bg-end) 100%);
  box-shadow: inset 0 1px rgba(255, 255, 255, 0.05);
}

.kpi::after {
  content: "";
  position: absolute;
  inset: 0 0 auto;
  height: 1px;
  background: linear-gradient(90deg, transparent, rgba(25, 194, 216, 0.55), transparent);
}

.kpi-label {
  color: var(--nai-muted);
  font-size: 9px;
  text-transform: uppercase;
  letter-spacing: 0.7px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.kpi-value {
  font-size: 18px;
  font-weight: 700;
  color: var(--nai-fg);
  letter-spacing: 0.2px;
}

.kpi--warn .kpi-value {
  color: var(--nai-warn);
}

.kpi--bad .kpi-value {
  color: var(--nai-bad);
}

.kpi--ok .kpi-value {
  color: var(--nai-ok);
}

.kpi-meta {
  grid-column: 1 / -1;
  display: flex;
  gap: var(--nai-space-5);
  color: var(--nai-dim);
  font-size: 9px;
  text-transform: uppercase;
  letter-spacing: 0.5px;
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

.tone--muted {
  color: var(--nai-dim);
}

.muted {
  color: var(--nai-dim);
}

/*
 * Header responsiveness. Fields are allowed to shrink (with ellipsis) so two
 * labels can never paint over each other, and low-priority ambient fields are
 * removed at explicit breakpoints instead of being squeezed to zero width.
 */
@media (max-width: 1720px) {
  .cursor-field {
    display: none;
  }
}

@media (max-width: 1560px) {
  .header-field--health {
    display: none;
  }
}

@media (max-width: 1480px) {
  /* Ambient discovery status is the first thing to go: MODULES, LAYOUT and
     WORKSPACE stay reachable, and measured attention remains visible. */
  .status-chip:not(.connection):not(.ticker-chip):not(.attention-chip) {
    display: none;
  }
}

@media (max-width: 1380px) {
  .header-field--namespace {
    display: none;
  }

  .brand-sub {
    display: none;
  }
}

@media (max-width: 1240px) {
  .ticker-control {
    display: none;
  }
}

@media (max-width: 1200px) {
  .header-field--clock {
    display: none;
  }
}

@media (max-width: 1040px) {
  .header-field {
    display: none;
  }
}

@media (max-width: 880px) {
  .status-chip.connection {
    display: none;
  }
}

@media (max-width: 900px) {
  .kpi-ribbon {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}
</style>
