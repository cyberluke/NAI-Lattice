<script setup lang="ts">
import { onBeforeUnmount, onMounted, provide, ref, watch, type Ref } from 'vue';
import { APP_CONTEXT_KEY, TIME_CONTEXT_KEY, type LatticeAppContext } from './app-context';
import CatalogDrawer from './extensions/CatalogDrawer.vue';
import type { CatalogModule, ExtensionModuleDescriptor } from './extensions/catalog';
import { ExtensionCatalog } from './extensions/catalog';
import type { Context } from './extensions/contracts';
import { LATTICE_CONTEXTS, LATTICE_INTENTS } from './extensions/contracts';
import { ExtensionTelemetryBus } from './extensions/telemetry-bus';
import { Fdc3Adapter } from './interop/adapter';
import { Fdc3WebGateway } from './interop/fdc3-web/gateway';
import {
  EMPTY_INTEROP_POLICY,
  INTEROP_DIRECTORY_PATH,
  InteropPolicyClient,
  type InteropHostPolicy,
} from './interop/fdc3-web/policy';
import { isApprovedFdc3App } from './interop/fdc3-web/identity';
import { FINOS_DIRECTORY_URL, FinosDirectoryClient } from './interop/directory';
import { LatticeInteropHub } from './interop/hub';
import { InteropJournal } from './interop/journal';
import { InteropEvidencePublisher } from './interop/evidence-publisher';
import { toAppProvidableMetadata } from './interop/metadata';
import { currentDashboardOrigin } from './interop/remote-url';
import { MarketsStore } from './markets/store';
import { ModuleTickerPublisher } from './modules/tickerPublisher';
import { QueryClient } from './query/client';
import { TracesClient } from './query/traces';
import { SignalClient } from './signal/client';
import { parseDeepLinks } from './shell/deeplinks';
import AppearanceStudio from './shell/AppearanceStudio.vue';
import GlobalToolbar from './shell/GlobalToolbar.vue';
import ShellChrome from './shell/ShellChrome.vue';
import WorkspaceDock from './shell/WorkspaceDock.vue';
import type { WorkspaceAction } from './shell/workspace-actions';
import { installModuleSdk, uninstallModuleSdk, type NaiLatticeSdkV1 } from './sdk/module-sdk';
import { InvestigationStore } from './state/investigation';
import { installTickerDiagnostics, tickerEngine } from './ticker/engine';
import { createTimeContextStore } from './time/context';
import { TelemetryFeed } from './telemetry/feed';
import { SummaryStore } from './telemetry/summary';
import {
  openExecutionChainInvestigation,
  readLatticeTraceId,
} from './interop/inspect-execution-chain';
import { getNpilotBridge, installNpilotAgentApi } from './npilot/bridge';
import { buildNpilotContextSnapshot } from './npilot/snapshot';
import { MODULE_TYPES, remoteAppDescriptorFromContext, type ModuleType } from './workspace/schema';
import {
  WORKSPACE_PRESET_KEY,
  isWorkspacePreset,
  loadWorkspacePreset,
  type WorkspacePreset,
} from './workspace/presets';
import {
  getBootHostWorkspaceState,
  pushHostWorkspaceState,
} from './workspace/host-state';
import { LayoutLibrary, defaultGlobalStorage } from './workspace/library';
import { appearanceController } from './theme/appearance';
import { LATTICE_VERSION } from './version';

const props = defineProps<{ context?: LatticeAppContext }>();

function createContext(
  dockRef: Ref<InstanceType<typeof WorkspaceDock> | null>,
): LatticeAppContext {
  const query = new QueryClient();
  const feed = new TelemetryFeed({ queryClient: query });
  const interopJournal = new InteropJournal();
  const interopEvidence = new InteropEvidencePublisher({ journal: interopJournal });
  const interopHub = new LatticeInteropHub({ journal: interopJournal });
  const markets = new MarketsStore();
  markets.attach(interopHub);
  const extensions = new ExtensionCatalog();
  const interopPolicy = new InteropPolicyClient();
  let hostPolicy: InteropHostPolicy = EMPTY_INTEROP_POLICY;
  const fdc3Gateway = new Fdc3WebGateway({
    hub: interopHub,
    localDirectory: () => extensions.directoryApps(),
    policy: () => hostPolicy,
    openApproved: (app) => {
      const target = dockRef.value;
      if (target === null) throw new Error('workspace is not ready');
      target.openFdc3App(app);
    },
    closeApproved: (instanceId) => {
      dockRef.value?.closeFdc3App(instanceId);
    },
    openLocal: async (appId) => {
      await interopHub.openApp(appId);
    },
    messageTarget: typeof window !== 'undefined' ? window : null,
    providerVersion: LATTICE_VERSION,
  });
  void interopPolicy.load().then((next) => {
    hostPolicy = next;
    fdc3Gateway.setPolicy(next);
  });
  return {
    feed,
    summary: new SummaryStore(),
    query,
    traces: new TracesClient(),
    signal: new SignalClient(),
    interop: new Fdc3Adapter(),
    interopHub,
    interopJournal,
    interopEvidence,
    finosDirectory: new FinosDirectoryClient({
      url: INTEROP_DIRECTORY_PATH,
      fallbackUrl: FINOS_DIRECTORY_URL,
      dashboardOrigin: currentDashboardOrigin(),
    }),
    interopPolicy,
    fdc3Gateway,
    markets,
    investigation: new InvestigationStore(),
    extensions,
    extensionTelemetry: new ExtensionTelemetryBus(feed),
  };
}

const deepLinks =
  typeof window === 'undefined' ? parseDeepLinks('') : parseDeepLinks(window.location.search);
const ownsContext = props.context === undefined;
const dock = ref<InstanceType<typeof WorkspaceDock> | null>(null);
const context = props.context ?? createContext(dock);
const timeContext = createTimeContextStore({ hub: context.interopHub });
const embed = deepLinks.embed;
provide(APP_CONTEXT_KEY, context);
provide(TIME_CONTEXT_KEY, timeContext);

const catalogOpen = ref(false);
const appearanceOpen = ref(false);
const workspacePreset = ref<WorkspacePreset>(loadWorkspacePreset());
let unsubscribeFocus: (() => void) | null = null;
let unsubscribeExternalContext: (() => void) | null = null;
let unsubscribeExternalIntent: (() => void) | null = null;
let unsubscribeHubTrace: (() => void) | null = null;
let stopTraceWatch: (() => void) | null = null;
let stopCatalogWatch: (() => void) | null = null;
let moduleSdk: NaiLatticeSdkV1 | null = null;
let uninstallTickerDiagnostics: (() => void) | null = null;
let uninstallNpilotApi: (() => void) | null = null;
let moduleTickerPublisher: ModuleTickerPublisher | null = null;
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
  hub.setExternalBroadcast((incoming, metadata) => {
    void context.interop.raiseAny(incoming, metadata);
  });

  const MARKET_INTENTS = new Set<string>([
    LATTICE_INTENTS.viewChart,
    LATTICE_INTENTS.viewInstrument,
    LATTICE_INTENTS.viewNews,
    LATTICE_INTENTS.viewQuote,
    LATTICE_INTENTS.viewResearch,
    LATTICE_INTENTS.researchInstrument,
  ]);

  // Built-in modules participate in the same app directory as extensions: an
  // installed module can raise InspectTrace/InspectExecutionChain or a standard
  // market intent and the shell resolves it to the corresponding panel.
  for (const moduleType of MODULE_TYPES as readonly ModuleType[]) {
    const appId = `nai.lattice.${moduleType}`;
    if (moduleType === 'remote-app') {
      builtinAppCleanups.push(
        hub.registerOpener(appId, (incoming) => openRemoteAppFromContext(incoming)),
      );
    } else if (moduleType === 'fdc3-app') {
      builtinAppCleanups.push(
        hub.registerOpener(appId, (incoming) => openFdc3AppFromContext(incoming)),
      );
    } else {
      builtinAppCleanups.push(
        hub.registerOpener(appId, () => {
          dock.value?.activateModule(moduleType);
        }),
      );
    }
    builtinAppCleanups.push(
      hub.registerIntentHandler(appId, (intent, incoming, metadata) => {
        if (intent === LATTICE_INTENTS.showResourceUtilization) {
          context.investigation.requestPanel('host');
          return;
        }
        if (intent === LATTICE_INTENTS.inspectExecutionChain) {
          return openExecutionChainInvestigation(incoming, {
            investigation: context.investigation,
            traces: context.traces,
          });
        }
        if (intent === LATTICE_INTENTS.inspectTrace) {
          const traceId = readLatticeTraceId(incoming);
          if (traceId !== null) context.investigation.setTrace(traceId);
          context.investigation.requestPanel('traces');
          return;
        }
        if (MARKET_INTENTS.has(intent)) {
          context.markets?.selectFromContext(incoming, metadata ?? null);
          try {
            hub.broadcast(incoming, {
              origin: 'shell',
              source: metadata?.source ?? { appId: 'nai.lattice.shell' },
              ...(metadata !== null && metadata !== undefined
                ? { metadata: { traceId: metadata.traceId } }
                : {}),
            });
          } catch {
            // A malformed external context is rejected locally.
          }
          context.investigation.requestPanel(moduleType);
          return incoming;
        }
      }),
    );
  }

  unsubscribeHubTrace = hub.onTraceContext((traceId) => {
    context.investigation.setTrace(traceId);
    context.investigation.requestPanel('traces');
  });
  unsubscribeExternalContext = context.interop.onContext((incoming, metadata) => {
    hub.receiveExternal(incoming, metadata);
  });
  unsubscribeExternalIntent = context.interop.onIntent((intent, incoming, metadata) => {
    const source = metadata?.source ?? { appId: 'fdc3.external-agent' };
    void hub
      .raiseIntent(intent, incoming, undefined, {
        source,
        ...(metadata !== null && metadata !== undefined
          ? { metadata: toAppProvidableMetadata(metadata) }
          : {}),
        direction: 'inbound',
      })
      .catch(() => {
        // No local app handles this intent; the external agent reports it.
      });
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

/** Catalog rows hand the pointer gesture to the dock so the drop lands live. */
function onCatalogDragModule(module: CatalogModule, event: PointerEvent): void {
  dock.value?.beginModuleDrag(module, event);
}

/** Close the catalog once the gesture becomes a drag: the workspace is the target. */
function onModuleDragStart(): void {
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

function switchWorkspacePreset(next: WorkspacePreset): void {
  dock.value?.switchPreset(next);
}

function openRemoteAppFromContext(incoming: Context | null | undefined): void {
  const target = dock.value;
  if (target === null) throw new Error('workspace is not ready');
  if (incoming === null || incoming === undefined) {
    target.activateModule('interop-directory');
    return;
  }
  if (incoming.type !== LATTICE_CONTEXTS.remoteApp) {
    throw new Error('remote app context is invalid');
  }
  const descriptor = remoteAppDescriptorFromContext(incoming);
  if (descriptor === null) {
    throw new Error('remote app descriptor failed validation');
  }
  target.openRemoteApp(descriptor);
}

function openFdc3AppFromContext(incoming: Context | null | undefined): void {
  const target = dock.value;
  if (target === null) throw new Error('workspace is not ready');
  if (incoming === null || incoming === undefined) {
    target.activateModule('interop-directory');
    return;
  }
  if (incoming.type !== LATTICE_CONTEXTS.fdc3App) {
    throw new Error('approved FDC3 app context is invalid');
  }
  const descriptor = {
    appId: incoming['appId'],
    title: incoming['title'],
    url: incoming['url'],
    origin: incoming['origin'],
    instanceId: incoming['instanceId'],
  };
  if (!isApprovedFdc3App(descriptor)) {
    throw new Error('approved FDC3 app descriptor failed validation');
  }
  target.openFdc3App(descriptor);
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
  if (context.markets !== undefined) {
    moduleTickerPublisher = new ModuleTickerPublisher({ markets: context.markets });
    moduleTickerPublisher.start();
  }
  if (getNpilotBridge() !== null) {
    const markets = context.markets;
    uninstallNpilotApi = installNpilotAgentApi(
      context.interopHub,
      () =>
        buildNpilotContextSnapshot({
          selected: markets?.selected.value ?? '',
          selectedName: markets?.selectedName.value ?? null,
          selectionMeta: markets?.selectionMeta.value ?? null,
          providerMeta: markets?.quotesMeta.value ?? null,
          hub: context.interopHub,
        }),
      typeof window !== 'undefined' ? window : globalThis,
    );
  }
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
  void hydrateSettingsFromHost();
});

async function hydrateSettingsFromHost(): Promise<void> {
  const hostState = await getBootHostWorkspaceState();
  if (hostState === null) return;
  if (hostState.appearance !== undefined) {
    appearanceController.hydrateFromHost(hostState.appearance);
  } else if (appearanceController.hasLocalSaved()) {
    void pushHostWorkspaceState({ appearance: appearanceController.state.value });
  }
  if (hostState.extensionProfile !== undefined) {
    context.extensions?.hydrateProfileFromHost(hostState.extensionProfile);
  } else if (context.extensions?.hasLocalProfile()) {
    void pushHostWorkspaceState({ extensionProfile: context.extensions.exportProfile() });
  }
  const library = new LayoutLibrary(defaultGlobalStorage());
  if (hostState.library !== undefined) {
    library.hydrateFromHost(hostState.library);
  } else if (library.list().length > 0) {
    void pushHostWorkspaceState({ library: library.exportDocument() });
  }
  const hasLocalPreset =
    typeof localStorage !== 'undefined' && localStorage.getItem(WORKSPACE_PRESET_KEY) !== null;
  if (!hasLocalPreset && isWorkspacePreset(hostState.preset) && hostState.preset !== workspacePreset.value) {
    dock.value?.switchPreset(hostState.preset);
  }
}

onBeforeUnmount(() => {
  if (typeof window !== 'undefined') window.removeEventListener('keydown', onTickerKeydown);
  if (moduleTickerPublisher !== null) {
    moduleTickerPublisher.stop();
    moduleTickerPublisher = null;
  }
  if (moduleSdk !== null) {
    uninstallModuleSdk(undefined, moduleSdk);
    moduleSdk = null;
  }
  if (uninstallTickerDiagnostics !== null) {
    uninstallTickerDiagnostics();
    uninstallTickerDiagnostics = null;
  }
  if (uninstallNpilotApi !== null) {
    uninstallNpilotApi();
    uninstallNpilotApi = null;
  }
  if (unsubscribeFocus !== null) {
    unsubscribeFocus();
    unsubscribeFocus = null;
  }
  if (unsubscribeExternalContext !== null) {
    unsubscribeExternalContext();
    unsubscribeExternalContext = null;
  }
  if (unsubscribeExternalIntent !== null) {
    unsubscribeExternalIntent();
    unsubscribeExternalIntent = null;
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
    context.interopEvidence?.dispose();
    context.markets?.dispose();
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
      :preset="workspacePreset"
      @action="onWorkspaceAction"
      @catalog="catalogOpen = true"
      @appearance="appearanceOpen = true"
      @preset="switchWorkspacePreset"
    />
    <GlobalToolbar v-if="!embed && workspacePreset !== 'markets'" />
    <main class="lattice-workspace" aria-label="NAI Lattice workspace">
      <WorkspaceDock
        ref="dock"
        :initial-preset="workspacePreset"
        @module-drag-start="onModuleDragStart"
        @preset-change="workspacePreset = $event"
      />
    </main>
    <CatalogDrawer
      :open="catalogOpen"
      @close="catalogOpen = false"
      @open-module="onCatalogOpenModule"
      @drag-module="onCatalogDragModule"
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
