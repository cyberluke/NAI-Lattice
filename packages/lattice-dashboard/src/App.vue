<script setup lang="ts">
import { onBeforeUnmount, onMounted, provide, ref, watch } from 'vue';
import { APP_CONTEXT_KEY, TIME_CONTEXT_KEY, type LatticeAppContext } from './app-context';
import CatalogDrawer from './extensions/CatalogDrawer.vue';
import type { CatalogModule, ExtensionModuleDescriptor } from './extensions/catalog';
import { ExtensionCatalog } from './extensions/catalog';
import type { Context } from './extensions/contracts';
import { LATTICE_CONTEXTS } from './extensions/contracts';
import { ExtensionTelemetryBus } from './extensions/telemetry-bus';
import { Fdc3Adapter } from './interop/adapter';
import { LatticeInteropHub } from './interop/hub';
import { QueryClient } from './query/client';
import { TracesClient } from './query/traces';
import { parseDeepLinks } from './shell/deeplinks';
import GlobalToolbar from './shell/GlobalToolbar.vue';
import AppearanceStudio from './shell/AppearanceStudio.vue';
import ShellChrome from './shell/ShellChrome.vue';
import WorkspaceDock from './shell/WorkspaceDock.vue';
import type { WorkspaceAction } from './shell/workspace-actions';
import { installModuleSdk, uninstallModuleSdk, type NaiLatticeSdkV1 } from './sdk/module-sdk';
import { InvestigationStore } from './state/investigation';
import { installTickerDiagnostics, tickerEngine } from './ticker/engine';
import { createTimeContextStore } from './time/context';
import { TelemetryFeed } from './telemetry/feed';
import { SummaryStore } from './telemetry/summary';
import { MODULE_TYPES, type ModuleType } from './workspace/schema';

const props = defineProps<{ context?: LatticeAppContext }>();

function createContext(): LatticeAppContext {
  const query = new QueryClient();
  const feed = new TelemetryFeed({ queryClient: query });
  return {
    feed,
    summary: new SummaryStore(),
    query,
    traces: new TracesClient(),
    interop: new Fdc3Adapter(),
    interopHub: new LatticeInteropHub(),
    investigation: new InvestigationStore(),
    extensions: new ExtensionCatalog(),
    extensionTelemetry: new ExtensionTelemetryBus(feed),
  };
}

function readTraceId(context: Context): string | null {
  const direct = context['traceId'] ?? context['trace_id'];
  if (typeof direct === 'string' && direct.trim().length > 0) return direct.trim();
  const id = context['id'];
  if (id !== null && typeof id === 'object' && !Array.isArray(id)) {
    const nested = (id as Record<string, unknown>)['traceId'] ?? (id as Record<string, unknown>)['trace_id'];
    if (typeof nested === 'string' && nested.trim().length > 0) return nested.trim();
  }
  return null;
}

const deepLinks =
  typeof window === 'undefined' ? parseDeepLinks('') : parseDeepLinks(window.location.search);
const ownsContext = props.context === undefined;
const context = props.context ?? createContext();
const timeContext = createTimeContextStore({ hub: context.interopHub });
const embed = deepLinks.embed;
provide(APP_CONTEXT_KEY, context);
provide(TIME_CONTEXT_KEY, timeContext);

const dock = ref<InstanceType<typeof WorkspaceDock> | null>(null);
const catalogOpen = ref(false);
const appearanceOpen = ref(false);
let unsubscribeFocus: (() => void) | null = null;
let unsubscribeExternalContext: (() => void) | null = null;
let unsubscribeHubTrace: (() => void) | null = null;
let stopTraceWatch: (() => void) | null = null;
let stopCatalogWatch: (() => void) | null = null;
let moduleSdk: NaiLatticeSdkV1 | null = null;
let uninstallTickerDiagnostics: (() => void) | null = null;
const builtinAppCleanups: Array<() => void> = [];
const extensionAppOpeners = new Map<string, () => void>();

function openExtension(moduleId: string): void {
  const module = context.extensions?.findExtensionById(moduleId);
  if (module === undefined || !module.loadable) {
    throw new Error(`extension ${moduleId} is not loadable`);
  }
  const target = dock.value;
  if (target === null) throw new Error('workspace is not ready');
  target.addExtension(module, context.extensions.configFor(module));
}

function syncExtensionApps(list: readonly ExtensionModuleDescriptor[]): void {
  const hub = context.interopHub;
  if (hub === undefined) return;
  const wanted = new Map(list.filter((module) => module.loadable).map((module) => [module.id, module]));
  for (const [id, remove] of extensionAppOpeners) {
    if (!wanted.has(id)) {
      remove();
      extensionAppOpeners.delete(id);
    }
  }
  for (const module of wanted.values()) {
    if (extensionAppOpeners.has(module.id)) continue;
    extensionAppOpeners.set(
      module.id,
      hub.registerOpener(module.id, () => openExtension(module.id)),
    );
  }
}

function registerInteropApps(): void {
  const hub = context.interopHub;
  if (hub === undefined) return;
  hub.setDirectoryProvider(() => context.extensions?.directoryApps() ?? []);
  hub.setExternalBroadcast((incoming) => {
    void context.interop.raiseAny(incoming as unknown as Context);
  });

  // Built-in modules participate in the same app directory as extensions: an
  // installed module can raise InspectTrace/InspectExecutionChain and the shell
  // resolves it to the corresponding Dockview panel.
  for (const moduleType of MODULE_TYPES as readonly ModuleType[]) {
    const appId = `nai.lattice.${moduleType}`;
    builtinAppCleanups.push(
      hub.registerOpener(appId, () => {
        dock.value?.activateModule(moduleType);
      }),
    );
    builtinAppCleanups.push(
      hub.registerIntentHandler(appId, (intent, incoming) => {
        if (intent === 'ShowResourceUtilization') {
          context.investigation.requestPanel('host');
          return;
        }
        if (intent === 'InspectTrace' || intent === 'InspectExecutionChain') {
          const traceId = readTraceId(incoming);
          if (traceId !== null) context.investigation.setTrace(traceId);
          context.investigation.requestPanel(
            intent === 'InspectExecutionChain' ? 'execution-chain' : 'traces',
          );
        }
      }),
    );
  }

  unsubscribeHubTrace = hub.onTraceContext((traceId) => {
    context.investigation.setTrace(traceId);
    context.investigation.requestPanel('traces');
  });
  unsubscribeExternalContext = context.interop.onContext((incoming) => {
    hub.receiveExternal(incoming);
  });
  stopCatalogWatch = watch(
    () => context.extensions?.extensions.value,
    (list) => {
      if (list !== undefined) syncExtensionApps(list);
    },
    { immediate: true },
  );
}

function onCatalogOpenModule(module: CatalogModule): void {
  if (module.kind === 'builtin') {
    dock.value?.activateModule(module.moduleType);
  } else {
    try {
      openExtension(module.id);
    } catch {
      // The catalog row already shows the reason; keep the drawer open.
      return;
    }
  }
  catalogOpen.value = false;
}

function applyDeepLinks(): void {
  if (deepLinks.trace !== null) context.investigation.setTrace(deepLinks.trace);
  if (deepLinks.component !== null) context.investigation.setComponent(deepLinks.component);
  if (deepLinks.timeMs !== null) {
    context.investigation.setSince(deepLinks.timeMs);
    const until = Math.max(deepLinks.timeMs + 1, Date.now());
    timeContext.setRange(deepLinks.timeMs, until);
  }
  const hasLink =
    deepLinks.panel !== null ||
    deepLinks.trace !== null ||
    deepLinks.component !== null ||
    deepLinks.timeMs !== null;
  // A plain reload must restore the saved layout untouched; only an explicit
  // deep link is allowed to focus or re-create a module.
  if (!hasLink) return;
  const target = deepLinks.panel ?? (deepLinks.trace !== null ? 'traces' : 'log-tail');
  context.investigation.requestPanel(target);
  // Dockview can still be restoring the saved layout when the deep link lands;
  // re-assert a trace focus once the workspace has settled so the selected
  // trace's CHAIN is visible instead of leaving an unrelated tab active.
  if (deepLinks.trace !== null && deepLinks.panel === null && typeof window !== 'undefined') {
    window.setTimeout(() => context.investigation.requestPanel('traces'), 150);
  }
}

function onWorkspaceAction(action: WorkspaceAction): void {
  dock.value?.perform(action);
}

function isTickerTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

/**
 * Global ticker pause works in both shell and embed hosts (`?embed=1` has no
 * header chip, but the same engine and shortcut remain available).
 */
function onTickerKeydown(event: KeyboardEvent): void {
  if (!event.altKey || !event.shiftKey || (event.key !== 'P' && event.key !== 'p')) return;
  if (isTickerTypingTarget(event.target)) return;
  event.preventDefault();
  tickerEngine.setGlobalPaused(!tickerEngine.isGlobalPaused());
}

onMounted(() => {
  moduleSdk = installModuleSdk(context);
  uninstallTickerDiagnostics = installTickerDiagnostics();
  if (typeof window !== 'undefined') window.addEventListener('keydown', onTickerKeydown);
  registerInteropApps();
  applyDeepLinks();
  unsubscribeFocus = context.interop.onFocusTrace((traceId) => {
    context.investigation.setTrace(traceId);
    context.investigation.requestPanel('traces');
  });
  // The shared investigation trace is broadcast once, from the shell, and
  // linked modules follow it. Echo suppression lives in the hub.
  stopTraceWatch = watch(
    () => context.investigation.trace.value,
    (traceId) => {
      if (traceId.length === 0) return;
      try {
        context.interopHub?.broadcast(
          {
            type: LATTICE_CONTEXTS.trace,
            traceId,
            id: { traceId },
          },
          { origin: 'shell' },
        );
      } catch {
        // A malformed trace id is rejected locally and never broadcast.
      }
    },
  );
  context.extensions?.start();
  context.extensionTelemetry?.start();
  context.feed.start();
  context.summary.start();
  void context.interop.connect();
});

onBeforeUnmount(() => {
  if (typeof window !== 'undefined') window.removeEventListener('keydown', onTickerKeydown);
  if (moduleSdk !== null) {
    uninstallModuleSdk(undefined, moduleSdk);
    moduleSdk = null;
  }
  if (uninstallTickerDiagnostics !== null) {
    uninstallTickerDiagnostics();
    uninstallTickerDiagnostics = null;
  }
  if (unsubscribeFocus !== null) {
    unsubscribeFocus();
    unsubscribeFocus = null;
  }
  if (unsubscribeExternalContext !== null) {
    unsubscribeExternalContext();
    unsubscribeExternalContext = null;
  }
  if (unsubscribeHubTrace !== null) {
    unsubscribeHubTrace();
    unsubscribeHubTrace = null;
  }
  if (stopTraceWatch !== null) {
    stopTraceWatch();
    stopTraceWatch = null;
  }
  if (stopCatalogWatch !== null) {
    stopCatalogWatch();
    stopCatalogWatch = null;
  }
  for (const cleanup of builtinAppCleanups.splice(0)) cleanup();
  for (const cleanup of extensionAppOpeners.values()) cleanup();
  extensionAppOpeners.clear();
  if (ownsContext) {
    context.extensions?.dispose();
    context.extensionTelemetry?.dispose();
    context.feed.dispose();
    context.summary.dispose();
    context.interop.dispose();
  }
});
</script>

<template>
  <div class="lattice-app" :class="{ 'lattice-app--embed': embed }">
    <ShellChrome
      v-if="!embed"
      @action="onWorkspaceAction"
      @catalog="catalogOpen = true"
      @appearance="appearanceOpen = true"
    />
    <GlobalToolbar v-if="!embed" />
    <main class="lattice-workspace" aria-label="NAI Lattice workspace">
      <WorkspaceDock ref="dock" />
    </main>
    <CatalogDrawer
      :open="catalogOpen"
      @close="catalogOpen = false"
      @open-module="onCatalogOpenModule"
    />
    <AppearanceStudio v-if="!embed" :open="appearanceOpen" @close="appearanceOpen = false" />
  </div>
</template>

<style scoped>
.lattice-app {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--nai-bg);
  color: var(--nai-fg);
  overflow: hidden;
}

.lattice-workspace {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}

.lattice-app--embed {
  height: 100vh;
}

.lattice-app--embed .lattice-workspace {
  height: 100vh;
}
</style>
