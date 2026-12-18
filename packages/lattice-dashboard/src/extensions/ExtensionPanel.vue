<script setup lang="ts">
/**
 * Dockview host for an installed extension.
 *
 * The extension implementation is never imported into the Lattice bundle: it
 * is an iframe served by the host from its own versioned package, with
 * `sandbox="allow-scripts"` (opaque origin) and a no-egress CSP. The panel owns
 * lifecycle, the status strip and the per-instance configuration form; the
 * module owns its analytical content.
 */
import { computed, inject, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import type { IDockviewPanelProps } from 'dockview-vue';
import { APP_CONTEXT_KEY } from '../app-context';
import type { ExtensionModuleParams, ModuleParams } from '../workspace/schema';
import { ExtensionBridge, type ExtensionRuntimeState } from './bridge';
import type { ExtensionModuleDescriptor } from './catalog';
import { createHostMetricsReader } from '../host/host-metrics';
import { getNpilotBridge } from '../npilot/bridge';
import ModuleConfigForm from './ModuleConfigForm.vue';
import { extensionEntryUrl } from './protocol';
import { tickerEngine } from '../ticker/engine';

// Shared across extension panels: one in-flight host-metrics fetch, one short
// cache. The sandbox never receives a network handle.
const hostMetricsReader = createHostMetricsReader();

const props = defineProps<{
  panel: IDockviewPanelProps<ModuleParams>;
  params: ExtensionModuleParams;
}>();

const injectedContext = inject(APP_CONTEXT_KEY);
if (injectedContext === undefined) throw new Error('extension context is missing');
const context: NonNullable<typeof injectedContext> = injectedContext;

const catalog = context.extensions;
const moduleInfo = computed(() =>
  catalog.findExtension(props.params.extensionId, props.params.extensionVersion),
);
const upgradeTarget = computed(() =>
  catalog.recommendedUpgradeFor(props.params.extensionId, props.params.extensionVersion),
);
const previousVersion = computed(() => props.params.previousVersion);
const rollbackTarget = computed(() => {
  const previous = previousVersion.value;
  if (previous !== undefined) {
    const exact = catalog.findExtension(props.params.extensionId, previous);
    if (exact?.loadable === true) return exact;
  }
  return catalog.rollbackVersionFor(props.params.extensionId, props.params.extensionVersion);
});
const rollbackIsPrevious = computed(
  () => previousVersion.value === rollbackTarget.value?.version,
);
const manifest = computed(() => moduleInfo.value?.manifest ?? null);
const loadable = computed(() => moduleInfo.value?.loadable === true);
const resolving = computed(
  () => catalog.catalogState.value === 'loading' && moduleInfo.value === undefined,
);
const unavailable = computed(() => {
  if (moduleInfo.value === undefined) {
    return resolving.value ? 'Resolving installed extension…' : 'Extension is not installed.';
  }
  return moduleInfo.value.unavailableReason ?? 'Extension is not loadable.';
});
const entryUrl = computed(() => {
  const module = moduleInfo.value;
  if (module === undefined || module.entryUrl === null || module.manifest === null) return null;
  return module.entryUrl || extensionEntryUrl(module.id, module.version, module.manifest.entry);
});
const effectiveConfig = computed<Record<string, unknown>>(() => {
  const module = moduleInfo.value;
  if (module !== undefined && module.manifest !== null) {
    return props.params.config ?? catalog.configFor(module);
  }
  return props.params.config ?? {};
});

const frameHost = ref<HTMLElement | null>(null);
const state = shallowRef<ExtensionRuntimeState>({ status: 'booting', detail: null });
const configOpen = ref(false);

let bridge: ExtensionBridge | null = null;
let iframe: HTMLIFrameElement | null = null;
let bootTimer: ReturnType<typeof setTimeout> | null = null;
let themeObserver: MutationObserver | null = null;
let removeWindowListener: (() => void) | null = null;
let removeContextListener: (() => void) | null = null;
let removeIntentListener: (() => void) | null = null;
let removeContextClearedListener: (() => void) | null = null;
let pendingHello: ((event: MessageEvent) => void) | null = null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const statusLabel = computed(() => state.value.status.toUpperCase());

function clearBootTimer(): void {
  if (bootTimer !== null) {
    clearTimeout(bootTimer);
    bootTimer = null;
  }
}

function teardown(): void {
  clearBootTimer();
  if (pendingHello !== null) {
    window.removeEventListener('message', pendingHello);
    pendingHello = null;
  }
  removeWindowListener?.();
  removeContextListener?.();
  removeIntentListener?.();
  removeContextClearedListener?.();
  removeWindowListener = null;
  removeContextListener = null;
  removeIntentListener = null;
  removeContextClearedListener = null;
  themeObserver?.disconnect();
  themeObserver = null;
  bridge?.dispose();
  bridge = null;
  if (iframe !== null) {
    iframe.remove();
    iframe = null;
  }
  if (state.value.status !== 'closed') {
    state.value = { status: 'closed', detail: null };
  }
}

function createBridge(frameWindow: Window): ExtensionBridge | null {
  const moduleManifest = manifest.value;
  if (moduleManifest === null) return null;
  const created = new ExtensionBridge({
    frameWindow,
    hostWindow: window,
    instanceId: props.params.instanceId,
    manifest: moduleManifest,
    config: effectiveConfig.value,
    hub: context.interopHub,
    telemetry: context.extensionTelemetry,
    queryClient: context.query,
    ticker: tickerEngine,
    signal: context.signal,
    hostMetrics: {
      read: () => hostMetricsReader.read(),
    },
    aiops: {
      status: () => {
        const bridge = getNpilotBridge();
        if (bridge === null) {
          return {
            available: false,
            detail: 'N-Pilot bridge is not installed in this WebView',
          };
        }
        if (bridge.aiops === undefined) {
          return {
            available: false,
            detail: 'The injected N-Pilot bridge does not expose aiops()',
          };
        }
        return { available: true, detail: null };
      },
      request: async (request) => {
        const bridge = getNpilotBridge();
        if (bridge?.aiops === undefined) {
          return {
            status: 'unavailable',
            detail: 'N-Pilot AIOps bridge is unavailable',
          };
        }
        return bridge.aiops(request);
      },
    },
    onOpenExternal: (url) => {
      try {
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.target = '_blank';
        anchor.rel = 'noopener noreferrer';
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        return true;
      } catch {
        return false;
      }
    },
    onConfigSaved: (config) => {
      saveConfig(config);
    },
    onOpenModule: (moduleId) => {
      void context.interopHub.openApp(moduleId).catch(() => {
        state.value = {
          status: 'degraded',
          detail: `requested module ${moduleId} is not available`,
        };
      });
    },
    onState: (next) => {
      state.value = next;
      if (next.status === 'ready' || next.status === 'degraded' || next.status === 'failed') {
        clearBootTimer();
      }
    },
  });
  bridge = created;
  created.attach();

  removeContextListener = context.interopHub.addContextListener(null, (incoming, metadata) => {
    if (moduleManifest.fdc3.contexts.subscribes.includes(incoming.type)) {
      created.pushContext(incoming, metadata);
    }
  });
  removeIntentListener = context.interopHub.registerIntentHandler(
    moduleManifest.id,
    (intent, incoming, metadata) => {
      created.pushIntent(intent, incoming, metadata);
    },
  );
  removeContextClearedListener = context.interopHub.onContextCleared((event) => {
    created.pushContextCleared(event.channelId, event.contextType);
  });
  removeWindowListener = context.interopHub.onWindow(() => created.pushWindow());

  // The host theme is a token contract, not a fixed stylesheet: any token
  // change on the document root is pushed to the module.
  themeObserver = new MutationObserver(() => created.pushTheme());
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class', 'style', 'data-theme'],
  });

  return created;
}

function setup(): void {
  teardown();
  const module = moduleInfo.value;
  const moduleManifest = manifest.value;
  const url = entryUrl.value;
  const host = frameHost.value;
  if (module === null || moduleManifest === null || url === null || host === null || !loadable.value) {
    return;
  }
  state.value = { status: 'booting', detail: null };

  const frame = document.createElement('iframe');
  frame.className = 'extension-frame';
  // Created imperatively, so Vue's scoped-CSS data attribute is absent: assign
  // sizing inline. Without this an iframe falls back to 300×150 and the module
  // is cropped inside a much larger Dockview panel (found in real Chromium).
  frame.style.display = 'block';
  frame.style.width = '100%';
  frame.style.height = '100%';
  frame.style.border = '0';
  frame.style.background = 'var(--nai-bg)';
  frame.title = `${moduleManifest.name} analytical extension`;
  // Opaque origin: no same-origin DOM access, no parent storage, no inherited
  // native privileges. The module talks only through the SDK bridge.
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.src = 'about:blank';
  host.appendChild(frame);
  iframe = frame;

  if (frame.contentWindow === null) {
    state.value = { status: 'failed', detail: 'module frame could not be created' };
    return;
  }

  // The module announces itself. Waiting for `hello` (rather than trusting a
  // frame created before load) also survives the about:blank→package
  // navigation and gives us the exact WindowProxy that owns the package.
  const onHello = (event: MessageEvent): void => {
    const frameElement = iframe;
    if (frameElement === null || event.source !== frameElement.contentWindow) return;
    const data: unknown = event.data;
    if (!isRecord(data)) return;
    if (
      data['v'] !== 1 ||
      data['kind'] !== 'hello' ||
      data['moduleId'] !== moduleManifest.id ||
      data['instanceId'] !== props.params.instanceId
    ) {
      return;
    }
    if (pendingHello === onHello) {
      window.removeEventListener('message', onHello);
      pendingHello = null;
    }
    const frameWindow = frameElement.contentWindow;
    if (frameWindow === null) return;
    const created = createBridge(frameWindow);
    created?.handleData(data);
  };
  pendingHello = onHello;
  window.addEventListener('message', onHello);
  // The module does not know its Dockview instance id ahead of time; the entry
  // URL carries it (the host ignores the query when serving the asset).
  const frameUrl = new URL(url, window.location.origin);
  frameUrl.searchParams.set('naiModule', moduleManifest.id);
  frameUrl.searchParams.set('naiInstance', props.params.instanceId);
  frameUrl.searchParams.set('naiModuleVersion', moduleManifest.version);
  frameUrl.searchParams.set('naiSdkVersion', '1');
  frame.src = `${frameUrl.pathname}${frameUrl.search}`;

  bootTimer = setTimeout(() => {
    if (state.value.status === 'booting') {
      state.value = {
        status: 'degraded',
        detail: 'module loaded but has not reported ready',
      };
    }
  }, 8_000);
}

function saveConfig(config: Record<string, unknown>): void {
  const next: ExtensionModuleParams = { ...props.params, config };
  try {
    props.panel.api.updateParameters(next);
  } catch {
    // Dockview may be tearing the panel down; the module still gets the value.
  }
  context.workspacePersistence?.saveNow();
  bridge?.pushConfig(config);
  configOpen.value = false;
}

function switchVersion(
  target: ExtensionModuleDescriptor | undefined,
  direction: 'upgrade' | 'rollback',
): void {
  if (target === undefined || !target.loadable) return;
  const currentConfig = props.params.config ?? effectiveConfig.value;
  const snapshots: Record<string, Record<string, unknown>> = {
    ...(props.params.versionConfigs ?? {}),
  };
  snapshots[props.params.extensionVersion] = currentConfig;
  const preferred = snapshots[target.version] ?? currentConfig;
  const config = catalog.migrateConfigFor(target, preferred);
  const next: ExtensionModuleParams = {
    ...props.params,
    extensionVersion: target.version,
    extensionName: target.name,
    config,
    versionConfigs: snapshots,
    previousVersion:
      direction === 'upgrade' ? props.params.extensionVersion : undefined,
  };
  try {
    props.panel.api.updateParameters(next);
  } catch {
    return;
  }
  context.workspacePersistence?.saveNow();
  configOpen.value = false;
}

function upgrade(): void {
  switchVersion(upgradeTarget.value, 'upgrade');
}

function rollback(): void {
  switchVersion(rollbackTarget.value, 'rollback');
}

function applyConfig(config: Record<string, unknown>): void {
  saveConfig(config);
}

function reload(): void {
  setup();
}

function retry(): void {
  setup();
}

watch(loadable, (value) => {
  if (value) setup();
  else teardown();
});

watch(
  () => moduleInfo.value?.key,
  (next, previous) => {
    if (next !== undefined && next !== previous && loadable.value) setup();
  },
);

watch(
  () => props.params.config,
  (config) => {
    if (config !== undefined) bridge?.pushConfig(config);
  },
  { deep: true },
);

onMounted(() => {
  if (loadable.value) setup();
});

onBeforeUnmount(() => {
  teardown();
});
</script>

<template>
  <div class="extension-root">
    <div class="extension-status" :class="`extension-status--${state.status}`">
      <span class="extension-dot" aria-hidden="true"></span>
      <span class="extension-name" :title="moduleInfo?.description ?? ''">
        {{ moduleInfo?.name ?? params.extensionName }}
      </span>
      <span class="extension-meta">
        {{ moduleInfo?.vendor.name ?? 'unknown vendor' }} · {{ params.extensionVersion }}
      </span>
      <span v-if="state.detail !== null" class="extension-detail" :title="state.detail">
        {{ state.detail }}
      </span>
      <span class="extension-state">{{ statusLabel }}</span>
      <button
        type="button"
        :disabled="!loadable"
        aria-label="Configure extension"
        title="Configure this extension instance"
        @click="configOpen = !configOpen"
      >
        CFG
      </button>
      <button
        type="button"
        :disabled="!loadable"
        aria-label="Reload extension"
        title="Reload the extension frame"
        @click="reload"
      >
        RELOAD
      </button>
      <button
        v-if="upgradeTarget"
        type="button"
        :disabled="!upgradeTarget.loadable"
        :aria-label="`Upgrade to ${upgradeTarget.version}`"
        :title="`Upgrade this panel to ${upgradeTarget.version}; layout and configuration are preserved`"
        @click="upgrade"
      >
        UPGRADE {{ upgradeTarget.version }}
      </button>
      <button
        v-if="rollbackTarget"
        type="button"
        :disabled="!rollbackTarget.loadable"
        :aria-label="`Roll back to ${rollbackTarget.version}`"
        :title="rollbackIsPrevious ? `Restore the previous active version ${rollbackTarget.version} with its configuration snapshot` : `Roll back this panel to the retained ${rollbackTarget.version} package`"
        @click="rollback"
      >
        {{ rollbackIsPrevious ? 'ROLLBACK PREVIOUS' : 'ROLLBACK' }} {{ rollbackTarget.version }}
      </button>
    </div>

    <div ref="frameHost" class="extension-frame-host"></div>

    <div v-if="configOpen && moduleInfo?.manifest?.config" class="extension-config" role="dialog" aria-label="Extension configuration">
      <header>
        <span>CONFIGURATION · {{ moduleInfo.name }}</span>
        <button type="button" aria-label="Close configuration" @click="configOpen = false">CLOSE</button>
      </header>
      <ModuleConfigForm
        :schema="moduleInfo.manifest.config.schema"
        :model-value="effectiveConfig"
        apply-label="SAVE INSTANCE"
        @apply="applyConfig"
      />
    </div>

    <div v-if="!loadable" class="extension-overlay" role="alert">
      <strong>{{ resolving ? 'Resolving extension' : 'Extension unavailable' }}</strong>
      <span>{{ unavailable }}</span>
      <div class="extension-overlay-actions">
        <button type="button" :disabled="resolving" @click="retry">RETRY</button>
        <button type="button" @click="catalog.refresh()">REFRESH CATALOG</button>
      </div>
    </div>

    <div v-else-if="state.status === 'failed'" class="extension-overlay" role="alert">
      <strong>Extension failed</strong>
      <span>{{ state.detail ?? 'The module reported a failure.' }}</span>
      <div class="extension-overlay-actions">
        <button type="button" @click="retry">RESTART MODULE</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.extension-root {
  position: relative;
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  background: var(--nai-bg);
}

.extension-status {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: var(--nai-space-3);
  height: 22px;
  padding: 0 var(--nai-space-4);
  border-bottom: var(--nai-hairline) solid var(--nai-line);
  background: var(--nai-panel-2);
  color: var(--nai-muted);
  font-size: 9px;
  letter-spacing: 0.4px;
  white-space: nowrap;
}

.extension-dot {
  width: 6px;
  height: 6px;
  background: var(--nai-dim);
}

.extension-status--ready .extension-dot {
  background: var(--nai-ok);
}

.extension-status--booting .extension-dot {
  background: var(--nai-warn);
}

.extension-status--degraded .extension-dot {
  background: var(--nai-warn);
}

.extension-status--failed .extension-dot {
  background: var(--nai-bad);
}

.extension-name {
  overflow: hidden;
  max-width: 220px;
  color: var(--nai-fg);
  text-overflow: ellipsis;
}

.extension-meta {
  color: var(--nai-dim);
}

.extension-detail {
  overflow: hidden;
  flex: 1 1 auto;
  min-width: 0;
  color: var(--nai-warn);
  text-overflow: ellipsis;
}

.extension-state {
  margin-left: auto;
  color: var(--nai-dim);
}

.extension-status button {
  flex: 0 0 auto;
  height: 16px;
  padding: 0 var(--nai-space-2);
  border: var(--nai-hairline) solid var(--nai-line);
  border-radius: 0;
  background: transparent;
  color: var(--nai-muted);
  font-family: var(--nai-font-ui);
  font-size: 9px;
  letter-spacing: 0.5px;
}

.extension-status button:hover:not(:disabled) {
  border-color: var(--nai-accent);
  color: var(--nai-accent);
}

.extension-status button:disabled {
  opacity: 0.4;
}

.extension-frame-host {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
}

.extension-frame {
  display: block;
  width: 100%;
  height: 100%;
  border: 0;
  background: var(--nai-bg);
}

.extension-config {
  position: absolute;
  top: 26px;
  right: var(--nai-space-4);
  z-index: 12;
  width: min(360px, calc(100% - 16px));
  padding: var(--nai-space-4);
  border: var(--nai-hairline) solid var(--nai-line-strong);
  background: var(--nai-panel);
  box-shadow: var(--nai-shadow);
}

.extension-config header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--nai-space-4);
  margin-bottom: var(--nai-space-4);
  color: var(--nai-fg);
  font-size: var(--nai-font-size-xs);
  letter-spacing: 0.4px;
}

.extension-config header button {
  height: 18px;
  padding: 0 var(--nai-space-3);
  border: var(--nai-hairline) solid var(--nai-line);
  background: transparent;
  color: var(--nai-muted);
  font-size: 9px;
}

.extension-overlay {
  position: absolute;
  inset: 22px 0 0;
  z-index: 10;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  justify-content: center;
  gap: var(--nai-space-3);
  padding: var(--nai-space-6);
  background: var(--nai-panel-2);
  color: var(--nai-bad);
  font-size: var(--nai-font-size-sm);
}

.extension-overlay span {
  max-width: 680px;
  color: var(--nai-muted);
}

.extension-overlay-actions {
  display: flex;
  gap: var(--nai-space-3);
  margin-top: var(--nai-space-3);
}

.extension-overlay-actions button {
  height: 22px;
  padding: 0 var(--nai-space-4);
  border: var(--nai-hairline) solid var(--nai-line-strong);
  border-radius: 0;
  background: transparent;
  color: var(--nai-muted);
  font-size: 9px;
  letter-spacing: 0.6px;
}

.extension-overlay-actions button:hover:not(:disabled) {
  border-color: var(--nai-accent);
  color: var(--nai-accent);
}
</style>


