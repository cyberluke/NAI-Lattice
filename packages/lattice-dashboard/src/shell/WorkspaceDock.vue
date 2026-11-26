<script setup lang="ts">
import {
  computed,
  inject,
  markRaw,
  onBeforeUnmount,
  onMounted,
  ref,
  shallowRef,
  watch,
} from 'vue';
import {
  DockviewVue,
  type DockviewApi,
  type DockviewReadyEvent,
  type VueComponent,
} from 'dockview-vue';
import type { SerializedDockview } from 'dockview-core';
import { APP_CONTEXT_KEY } from '../app-context';
import {
  isApprovedFdc3App,
  type ApprovedFdc3App,
} from '../interop/fdc3-web/identity';
import { duplicateFdc3Descriptor } from '../interop/fdc3-web/duplicate';
import type { CatalogModule, ExtensionModuleDescriptor } from '../extensions/catalog';
import {
  nextExtensionInstanceId,
  nextInstanceId,
  seedInstanceId,
  EXTENSION_MODULE_TYPE,
  isBuiltinModuleParams,
  isExtensionModuleParams,
  isModuleParams,
  isRemoteAppDescriptor,
  MODULE_TITLES,
  type BuiltinModuleParams,
  type ExtensionModuleParams,
  type ModuleType,
  type RemoteAppDescriptor,
} from '../workspace/schema';
import { WorkspaceStore } from '../workspace/store';
import {
  loadWorkspacePreset,
  saveWorkspacePreset,
  workspaceCorruptKey,
  workspaceStorageKey,
  type WorkspacePreset,
} from '../workspace/presets';
import { currentDashboardOrigin } from '../interop/remote-url';
import { appearanceController } from '../theme/appearance';
import {
  moduleFamilyForBuiltin,
  moduleFamilyForExtension,
  type ModuleFamily,
} from '../theme/saigon';
import type { WorkspaceAction } from './workspace-actions';
import { popoutActivePanel, type PopoutCapableApi, type PopoutOutcome } from './popout';
import {
  beginCatalogDrag,
  groupIndicator,
  splitDirection,
  tabIndicator,
  tabInsertIndex,
  type CatalogDragPreview,
  type DropDirection,
  type ModuleDropTarget,
  type Point,
  type Rect,
} from './module-drag';
import { parseDeepLinks } from './deeplinks';
import LatticeTab from './LatticeTab.vue';
import PanelHost from './PanelHost.vue';

interface Disposable {
  dispose(): void;
}

interface DockPlacement {
  referenceGroup: string;
  direction: DropDirection;
  index?: number;
}

const context = inject(APP_CONTEXT_KEY);
if (context === undefined) throw new Error('workspace context is missing');
const appContext: NonNullable<typeof context> = context;

const embed =
  typeof window === 'undefined' ? false : parseDeepLinks(window.location.search).embed;

const props = withDefaults(
  defineProps<{
    /** Initial preset; the persisted preference is the default. */
    initialPreset?: WorkspacePreset;
  }>(),
  { initialPreset: 'saigon' },
);

const emit = defineEmits<{
  moduleDragStart: [];
  moduleDragEnd: [dropped: boolean];
  presetChange: [preset: WorkspacePreset];
}>();

const api = shallowRef<DockviewApi | null>(null);
const rootEl = ref<HTMLElement | null>(null);
const maximized = shallowRef(false);
const notice = shallowRef<string | null>(null);
const noticeTone = shallowRef<'warn' | 'info'>('warn');
const preset = ref<WorkspacePreset>(
  props.initialPreset ?? loadWorkspacePreset(),
);
let store = new WorkspaceStore(
  undefined,
  undefined,
  workspaceStorageKey(preset.value),
  workspaceCorruptKey(preset.value),
);
const disposables: Disposable[] = [];
let hydrating = true;
let noticeTimer: ReturnType<typeof setTimeout> | null = null;
let headerSyncTimer: ReturnType<typeof setTimeout> | null = null;
let cancelModuleDrag: (() => void) | null = null;

/**
 * The appearance controller already tracks the OS reduced-motion query; this
 * local ref exists so Dockview's theme adapter is updated when the OS setting
 * flips while the dashboard is open.
 */
const mediaReduced = ref(
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
    : false,
);
const mediaQuery =
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : null;

const components = markRaw({
  module: PanelHost,
}) as unknown as Record<string, VueComponent>;
// dockview-vue types the prop as its own VueComponent alias, which is stricter
// than Vue's generated component type. The runtime contract is unchanged.
const tabComponent = markRaw(LatticeTab) as unknown as VueComponent;

/**
 * Saigon is the default theme and the dock theme object is rebuilt from the
 * live appearance settings. The class lands on Dockview's internal root, so the
 * token layer applies to tabs, groups and floating chrome.
 */
const dockviewTheme = computed(() =>
  appearanceController.dockTheme(mediaReduced.value || appearanceController.settings.value.dnd.reducedMotion),
);

/** Catalog drag visual state. */
const dragPreview = shallowRef<CatalogDragPreview | null>(null);
const dropTarget = shallowRef<ModuleDropTarget | null>(null);

const dropIndicatorStyle = computed<Record<string, string> | null>(() => {
  const target = dropTarget.value;
  const preview = dragPreview.value;
  if (target === null) return null;
  const rect = target.indicator;
  return {
    left: `${rect.left}px`,
    top: `${rect.top}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
    '--nai-drop-accent': preview?.accent ?? 'var(--nai-accent)',
  };
});

const dropLabel = computed(() => {
  const target = dropTarget.value;
  if (target === null) return '';
  if (target.indicator.kind === 'tab' || target.tabIndex !== undefined) return 'MOVE TO TAB';
  switch (target.direction) {
    case 'left':
      return 'SPLIT LEFT';
    case 'right':
      return 'SPLIT RIGHT';
    case 'above':
      return 'SPLIT ABOVE';
    case 'below':
      return 'SPLIT BELOW';
    case 'within':
    default:
      return 'ADD AS TAB';
  }
});

function showNotice(message: string, tone: 'warn' | 'info' = 'warn', durationMs = 12_000): void {
  notice.value = message;
  noticeTone.value = tone;
  if (noticeTimer !== null) clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    noticeTimer = null;
    notice.value = null;
  }, durationMs);
}

function dismissNotice(): void {
  if (noticeTimer !== null) {
    clearTimeout(noticeTimer);
    noticeTimer = null;
  }
  notice.value = null;
}

function tabMenuItems(): string[] {
  const items = ['maximize', 'float'];
  if (!embed) items.push('popout');
  items.push('separator', 'close', 'closeOthers');
  return items;
}

function headerPosition(): 'top' | 'bottom' | 'left' | 'right' {
  return appearanceController.settings.value.tabs.headerPosition;
}

/**
 * Applies the appearance header position to every docked group and to groups
 * created later. This is a live theme setting, not a one-time layout mutation.
 */
function scheduleHeaderSync(instance: DockviewApi): void {
  if (headerSyncTimer !== null) clearTimeout(headerSyncTimer);
  headerSyncTimer = setTimeout(() => {
    headerSyncTimer = null;
    if (api.value !== instance || hydrating) return;
    // A drag transaction owns the groups until pointerup; the following
    // layout change schedules the sync again.
    if (dockDragActive) return;
    applyHeaderPositions(instance);
  }, 0);
}

function applyHeaderPositions(instance: DockviewApi): void {
  const position = headerPosition();
  for (const group of instance.groups) {
    try {
      if (group.api.getHeaderPosition() !== position) group.api.setHeaderPosition(position);
    } catch {
      // Floating/popout groups may reject a header-position change; keep them.
    }
  }
}

function onReady(event: DockviewReadyEvent): void {
  const instance = markRaw(event.api);
  api.value = instance;
  const loaded = store.load();
  if (loaded.notice !== null) showNotice(loaded.notice, 'warn', 14_000);
  const appearanceNotice = appearanceController.loadNotice;
  if (appearanceNotice !== null) {
    showNotice(appearanceNotice, 'warn', 12_000);
    appearanceController.clearNotice();
  }

  try {
    if (loaded.layout !== null) instance.fromJSON(loaded.layout);
    if (instance.panels.length === 0) {
      seed(instance);
      // A reset/migration is persisted immediately so the canonical layout is
      // restored silently on the next reload instead of re-triggering the notice.
      if (loaded.reason !== 'missing') store.save(instance.toJSON());
    }
  } catch {
    resetWorkspace(instance);
    showNotice(
      'The saved workspace could not be restored by Dockview; the canonical layout was restored.',
      'warn',
      14_000,
    );
  }

  hydrating = false;
  emit('presetChange', preset.value);
  applyHeaderPositions(instance);
  reconcileFdc3Instances(instance);
  // Runtime Dockview options: the theme adapter is updated live by the
  // appearance watcher below; the context menu is the contextual command
  // surface for FLOAT / MAX / POP / close.
  instance.updateOptions({
    theme: dockviewTheme.value,
    getTabContextMenuItems: () => tabMenuItems() as never,
  } as never);

  appContext.workspacePersistence = {
    saveNow: () => {
      const layout = instance.toJSON();
      store.scheduleSave(layout, 0);
    },
    snapshot: () => instance.toJSON(),
    restore: (layout) => restoreLayout(layout),
    reset: () => resetWorkspace(instance),
  };
  disposables.push(
    instance.onWillDragPanel(() => {
      dockDragActive = true;
    }),
    instance.onWillDragGroup(() => {
      dockDragActive = true;
    }),
    instance.onDidLayoutChange(() => {
      if (hydrating) return;
      store.scheduleSave(instance.toJSON());
    }),
    instance.onDidMaximizedGroupChange((change) => {
      maximized.value = change.isMaximized;
    }),
    instance.onDidAddGroup(() => {
      // Never mutate a group synchronously while Dockview is still publishing
      // it. A redock/merge can create a group mid-drop; calling
      // setHeaderPosition() there overlaps the move transaction and can leave
      // a stale panel/group reference. Defer until the mutation has settled.
      scheduleHeaderSync(instance);
    }),
  );

  const request = appContext.investigation.panelRequest.value;
  if (request !== null) activateModule(request.panel);
}

/**
 * Drops the persisted layout, rebuilds the canonical one and persists it, so a
 * layout Dockview cannot restore never survives to the next reload.
 */
function resetWorkspace(instance: DockviewApi): void {
  hydrating = true;
  try {
    store.clear();
    instance.clear();
    seed(instance);
    store.save(instance.toJSON());
    applyHeaderPositions(instance);
    reconcileFdc3Instances(instance);
  } finally {
    hydrating = false;
  }
}

/** Current layout snapshot for named workspace layouts / export. */
function snapshotLayout(): SerializedDockview | null {
  return api.value?.toJSON() ?? null;
}

/** Restores a validated layout; the previous layout is rolled back on error. */
function restoreLayout(layout: SerializedDockview): string | null {
  const instance = api.value;
  if (instance === null) return 'The workspace is not ready.';
  const previous = instance.toJSON();
  hydrating = true;
  try {
    instance.fromJSON(layout);
    applyHeaderPositions(instance);
    reconcileFdc3Instances(instance);
    store.scheduleSave(instance.toJSON(), 0);
    return null;
  } catch (error) {
    try {
      instance.fromJSON(previous);
      reconcileFdc3Instances(instance);
    } catch {
      // Best effort; the caller still receives the original failure.
    }
    return error instanceof Error ? error.message : 'Dockview rejected the layout.';
  } finally {
    hydrating = false;
  }
}

function seedSaigon(instance: DockviewApi): void {
  const logId = seedInstanceId('log-tail');
  const overviewId = seedInstanceId('overview');
  const tracesId = seedInstanceId('traces');
  const errorsId = seedInstanceId('errors');
  const healthId = seedInstanceId('health');
  const componentsId = seedInstanceId('components');
  const storageId = seedInstanceId('storage');
  const hostId = seedInstanceId('host');
  const topologyId = seedInstanceId('topology');
  const executionChainId = seedInstanceId('execution-chain');

  addModule(instance, 'log-tail', {
    id: logId,
    initialWidth: 960,
    initialHeight: 620,
  });
  addModule(instance, 'overview', {
    id: overviewId,
    position: { referencePanel: logId, direction: 'within' },
  });
  addModule(instance, 'traces', {
    id: tracesId,
    initialHeight: 268,
    position: { referencePanel: logId, direction: 'below' },
  });
  addModule(instance, 'errors', {
    id: errorsId,
    position: { referencePanel: tracesId, direction: 'within' },
  });
  addModule(instance, 'topology', {
    id: topologyId,
    position: { referencePanel: tracesId, direction: 'within' },
  });
  // Fourth tab in the investigation group. Existing v4 layouts stay valid:
  // the module is added to fresh/reset layouts without a schema bump.
  addModule(instance, 'execution-chain', {
    id: executionChainId,
    position: { referencePanel: tracesId, direction: 'within' },
  });
  addModule(instance, 'health', {
    id: healthId,
    initialWidth: 600,
    position: { referencePanel: logId, direction: 'right' },
  });
  // One right-hand group (Health / Storage / Components / Host & GPU) so the
  // Storage class table gets the full column height instead of a 200 px sliver.
  addModule(instance, 'storage', {
    id: storageId,
    position: { referencePanel: healthId, direction: 'within' },
  });
  addModule(instance, 'components', {
    id: componentsId,
    position: { referencePanel: healthId, direction: 'within' },
  });
  addModule(instance, 'host', {
    id: hostId,
    position: { referencePanel: healthId, direction: 'within' },
  });

  // Each group keeps its own active tab: show Health (not the last tab added)
  // on the right, Traces in the bottom group, and the log tail on the left.
  const healthPanel = instance.getPanel(healthId);
  if (healthPanel !== undefined) healthPanel.api.setActive();

  const tracesPanel = instance.getPanel(tracesId);
  if (tracesPanel !== undefined) tracesPanel.api.setActive();

  const logPanel = instance.getPanel(logId);
  if (logPanel !== undefined) logPanel.api.setActive();
}

function seed(instance: DockviewApi): void {
  if (preset.value === 'markets') seedMarkets(instance);
  else seedSaigon(instance);
}

/**
 * Optional cross-application financial workspace. Every panel is an ordinary
 * built-in module; the only shared state is the standard fdc3.instrument
 * context and the read-only Markets provider. No trading surface exists.
 */
function seedMarkets(instance: DockviewApi): void {  const watchId = seedInstanceId('markets-watchlist');
  const chartId = seedInstanceId('markets-chart');
  const companyId = seedInstanceId('markets-company');
  const newsId = seedInstanceId('markets-news');
  const researchId = seedInstanceId('markets-research');
  const inspectorId = seedInstanceId('interop-inspector');
  const directoryId = seedInstanceId('interop-directory');

  addModule(instance, 'markets-watchlist', {
    id: watchId,
    initialWidth: 390,
    initialHeight: 760,
  });
  addModule(instance, 'markets-chart', {
    id: chartId,
    initialWidth: 760,
    position: { referencePanel: watchId, direction: 'right' },
  });
  addModule(instance, 'markets-company', {
    id: companyId,
    initialWidth: 360,
    position: { referencePanel: chartId, direction: 'right' },
  });
  addModule(instance, 'markets-news', {
    id: newsId,
    initialHeight: 300,
    position: { referencePanel: chartId, direction: 'below' },
  });
  addModule(instance, 'markets-research', {
    id: researchId,
    initialHeight: 340,
    position: { referencePanel: companyId, direction: 'below' },
  });
  // Interop surfaces live as tabs with the news group, not as extra columns.
  addModule(instance, 'interop-inspector', {
    id: inspectorId,
    position: { referencePanel: newsId, direction: 'within' },
  });
  addModule(instance, 'interop-directory', {
    id: directoryId,
    position: { referencePanel: newsId, direction: 'within' },
  });

  const chartPanel = instance.getPanel(chartId);
  if (chartPanel !== undefined) chartPanel.api.setActive();
  const watchPanel = instance.getPanel(watchId);
  if (watchPanel !== undefined) watchPanel.api.setActive();
  const newsPanel = instance.getPanel(newsId);
  if (newsPanel !== undefined) newsPanel.api.setActive();
}

/**
 * Add installed SIGNAL surfaces to the Markets workspace as tabs in the news
 * group. They remain independently dockable panels; a missing/uninstalled
 * module is simply skipped. The catalog can load after the initial seed, so a
 * watcher invokes this once when both the preset and the catalog are ready.
 */
function addInstalledSignalSurfaces(instance: DockviewApi, referencePanel: string): void {
  const wanted = ['nai.signal.peer-mesh', 'nai.signal.connections', 'nai.signal.dossier'];
  const reference = instance.getPanel(referencePanel);
  const placement =
    reference !== undefined
      ? ({ referenceGroup: reference.api.group.id, direction: 'within' } as const)
      : undefined;
  let added = 0;
  for (const id of wanted) {
    const descriptor = appContext.extensions.findExtensionById(id);
    if (descriptor === undefined || !descriptor.loadable) continue;
    const alreadyPresent = instance.panels.some((panel) => {
      const params = panel.params;
      return isExtensionModuleParams(params) && params.extensionId === id;
    });
    if (alreadyPresent) continue;
    const panelId = addExtension(
      descriptor,
      appContext.extensions.configFor(descriptor),
      placement,
    );
    if (panelId !== null) added += 1;
  }
  if (added > 0) {
    showNotice(
      `Added ${added} installed SIGNAL surface${added === 1 ? '' : 's'} to the Markets workspace.`,
      'info',
      8_000,
    );
  }
}

let marketsSignalSeeded = false;
watch(
  [() => appContext.extensions.loadableExtensions.value.length, preset, api],
  () => {
    if (marketsSignalSeeded || preset.value !== 'markets') return;
    const instance = api.value;
    if (instance === null) return;
    const reference = instance.getPanel(seedInstanceId('markets-news'));
    if (reference === undefined) return;
    const installed = ['nai.signal.peer-mesh', 'nai.signal.connections', 'nai.signal.dossier'].some(
      (id) => appContext.extensions.findExtensionById(id)?.loadable === true,
    );
    if (!installed) return;
    marketsSignalSeeded = true;
    addInstalledSignalSurfaces(instance, reference.id);
  },
  { immediate: true },
);

function addModule(
  instance: DockviewApi,
  type: ModuleType,
  placement: {
    id: string;
    initialWidth?: number;
    initialHeight?: number;
    position?: { referencePanel: string; direction: 'left' | 'right' | 'above' | 'below' | 'within' };
  },
): void {
  const params: BuiltinModuleParams = { moduleType: type, instanceId: placement.id };
  instance.addPanel({
    id: placement.id,
    component: 'module',
    title: MODULE_TITLES[type],
    params,
    initialWidth: placement.initialWidth,
    initialHeight: placement.initialHeight,
    ...(placement.position !== undefined ? { position: placement.position } : {}),
  });
}

function findPanel(type: ModuleType) {
  const instance = api.value;
  if (instance === null) return undefined;
  return instance.panels.find(
    (panel) =>
      panel.view.contentComponent === 'module' &&
      isBuiltinModuleParams(panel.params) &&
      panel.params.moduleType === type,
  );
}

/**
 * Reconciles approved-app gateway instances with the panels that actually
 * exist after a layout restore, preset switch or panel removal. Ordinary tab
 * moves do not call this: the live iframe and MessagePort survive Dockview
 * reparenting. If a transition did recreate the frame, the panel detach/attach
 * path invalidates the old generation explicitly.
 */
function reconcileFdc3Instances(instance: DockviewApi): void {
  const gateway = appContext.fdc3Gateway;
  if (gateway === undefined) return;
  const active = new Set<string>();
  for (const panel of instance.panels) {
    if (!isBuiltinModuleParams(panel.params)) continue;
    if (panel.params.moduleType !== 'fdc3-app') continue;
    const app = panel.params.fdc3App;
    if (app !== undefined) active.add(app.instanceId);
  }
  gateway.reconcileInstances(active);
}

/**
 * Adds an independently installed extension as a first-class Dockview panel.
 * The panel persists its module id/version/config; no Lattice source import is
 * involved, so the same operation works for a vendor module after installation.
 */
function addExtension(
  module: ExtensionModuleDescriptor,
  config?: Record<string, unknown>,
  placement?: DockPlacement,
): string | null {
  const instance = api.value;
  if (instance === null) return null;
  try {
    if (!module.loadable) {
      showNotice(
        `${module.name} is not loadable: ${module.unavailableReason ?? 'unknown reason'}`,
        'warn',
        10_000,
      );
      return null;
    }
    const ids = instance.panels.map((panel) => panel.id);
    const instanceId = nextExtensionInstanceId(module.id, ids);
    const suffix = instanceId.slice(instanceId.lastIndexOf('@') + 1);
    const params: ExtensionModuleParams = {
      moduleType: EXTENSION_MODULE_TYPE,
      instanceId,
      extensionId: module.id,
      extensionName: module.name,
      extensionVersion: module.version,
      ...(config !== undefined ? { config } : {}),
    };
    // Programmatic opens keep the current stable-group behaviour; catalog drag
    // and explicit placement pass an exact group/edge target instead.
    const reference =
      instance.getPanel(seedInstanceId('log-tail')) ?? instance.panels[0] ?? instance.activePanel;
    const position =
      placement ??
      (reference !== undefined
        ? ({ referencePanel: reference.id, direction: 'within' } as const)
        : undefined);
    instance.addPanel({
      id: instanceId,
      component: 'module',
      title: `${module.name} · ${suffix}`,
      params,
      renderer: 'always',
      minimumWidth: module.manifest?.minSize.width ?? 320,
      minimumHeight: module.manifest?.minSize.height ?? 220,
      ...(position !== undefined ? { position } : {}),
    });
    const panel = instance.getPanel(instanceId);
    panel?.api.setActive();
    return instanceId;
  } catch (error) {
    showNotice(
      `Could not open extension: ${error instanceof Error ? error.message : 'unknown error'}`,
      'warn',
      9000,
    );
    return null;
  }
}

function activateModule(type: ModuleType): void {
  // Remote/approved FDC3 apps need a validated descriptor; the directory owns
  // that path. A blank panel would persist invalid module parameters.
  if (type === 'remote-app' || type === 'fdc3-app') {
    activateModule('interop-directory');
    return;
  }
  const instance = api.value;
  if (instance === null) return;
  try {
    const existing = findPanel(type);
    if (existing !== undefined) {
      existing.api.setActive();
      return;
    }
    const ids = instance.panels.map((panel) => panel.id);
    const instanceId = nextInstanceId(type, ids);
    const first = instance.panels[0];
    addModule(instance, type, {
      id: instanceId,
      initialWidth: type === 'log-tail' ? 720 : 460,
      initialHeight: type === 'traces' ? 280 : 420,
      ...(first !== undefined
        ? { position: { referencePanel: first.id, direction: 'right' as const } }
        : {}),
    });
  } catch (error) {
    showNotice(
      `Could not open module: ${error instanceof Error ? error.message : 'unknown error'}`,
      'warn',
      8000,
    );
  }
}

function remoteInstanceId(appId: string, ids: string[]): string {
  const base = `remote:${appId}`;
  if (!ids.includes(base)) return base;
  let index = 2;
  while (ids.includes(`${base}#${index}`)) index += 1;
  return `${base}#${index}`;
}

/**
 * Opens a validated FINOS directory record as a sandboxed remote-app panel.
 * This is never a signed extension and never receives a Lattice capability.
 */
function openRemoteApp(descriptor: RemoteAppDescriptor): string | null {
  const instance = api.value;
  if (instance === null) return null;
  if (!isRemoteAppDescriptor(descriptor)) {
    showNotice('Remote app descriptor failed the HTTPS/origin policy.', 'warn', 9000);
    return null;
  }
  if (descriptor.origin === currentDashboardOrigin()) {
    showNotice('A remote app must not share the dashboard origin.', 'warn', 9000);
    return null;
  }
  const ids = instance.panels.map((panel) => panel.id);
  const instanceId = remoteInstanceId(descriptor.appId, ids);
  const params: BuiltinModuleParams = {
    moduleType: 'remote-app',
    instanceId,
    remote: descriptor,
  };
  instance.addPanel({
    id: instanceId,
    component: 'module',
    title: descriptor.title,
    params,
    renderer: 'always',
    minimumWidth: 480,
    minimumHeight: 320,
  });
  instance.getPanel(instanceId)?.api.setActive();
  return instanceId;
}

/**
 * Opens an approved FDC3 application panel. The panel uses the app's own
 * getAgent() and the official WCP/DACP gateway; no NAI SDK is injected.
 */
function openFdc3App(descriptor: ApprovedFdc3App): string | null {
  const instance = api.value;
  if (instance === null) return null;
  if (!isApprovedFdc3App(descriptor)) {
    showNotice('Approved FDC3 app descriptor failed validation.', 'warn', 9000);
    return null;
  }
  if (descriptor.origin === currentDashboardOrigin()) {
    showNotice('An FDC3 application must not share the dashboard origin.', 'warn', 9000);
    return null;
  }
  const panelId = `fdc3:${descriptor.instanceId}`;
  const existing = instance.getPanel(panelId);
  if (existing !== undefined) {
    existing.api.setActive();
    return panelId;
  }
  const params: BuiltinModuleParams = {
    moduleType: 'fdc3-app',
    instanceId: panelId,
    fdc3App: descriptor,
  };
  instance.addPanel({
    id: panelId,
    component: 'module',
    title: descriptor.title,
    params,
    renderer: 'always',
    minimumWidth: 520,
    minimumHeight: 360,
  });
  instance.getPanel(panelId)?.api.setActive();
  return panelId;
}

function closeFdc3App(instanceId: string): void {
  const instance = api.value;
  if (instance === null) return;
  for (const panel of instance.panels) {
    if (!isBuiltinModuleParams(panel.params)) continue;
    if (
      panel.params.moduleType === 'fdc3-app' &&
      panel.params.fdc3App?.instanceId === instanceId
    ) {
      instance.removePanel(panel);
      return;
    }
  }
}

/**
 * Switches between the canonical Saigon workspace and the optional Markets
 * workspace. Each preset keeps its own versioned key; switching flushes the
 * current layout first and never deletes it.
 */
function switchPreset(next: WorkspacePreset): void {
  if (next === preset.value) {
    emit('presetChange', next);
    return;
  }
  const instance = api.value;
  store.flush();
  preset.value = next;
  saveWorkspacePreset(next);
  store = new WorkspaceStore(
    undefined,
    undefined,
    workspaceStorageKey(next),
    workspaceCorruptKey(next),
  );
  emit('presetChange', next);
  if (instance === null) return;
  hydrating = true;
  try {
    instance.clear();
    const loaded = store.load();
    if (loaded.notice !== null) showNotice(loaded.notice, 'warn', 14_000);
    if (loaded.layout !== null) instance.fromJSON(loaded.layout);
    if (instance.panels.length === 0) {
      seed(instance);
      store.save(instance.toJSON());
    }
    applyHeaderPositions(instance);
    reconcileFdc3Instances(instance);
  } catch {
    resetWorkspace(instance);
    showNotice(
      'The workspace preset could not be restored; its canonical layout was rebuilt.',
      'warn',
      14_000,
    );
  } finally {
    hydrating = false;
  }
}

function dragPreviewFor(module: CatalogModule): CatalogDragPreview {
  const family: ModuleFamily =
    module.kind === 'builtin'
      ? moduleFamilyForBuiltin(module.moduleType)
      : moduleFamilyForExtension(module.id, module.product);
  return {
    module,
    family,
    accent: appearanceController.settings.value.moduleFamilies[family].accent,
  };
}

function toHostRect(rect: DOMRect, host: Rect): Rect {
  return {
    left: rect.left - host.left,
    top: rect.top - host.top,
    width: rect.width,
    height: rect.height,
  };
}

/**
 * Resolves the pointer position against the real Dockview DOM: tab strips,
 * content quadrants and group edges. Pure geometry lives in module-drag.ts so
 * it can be tested without layout.
 */
function resolveDropTarget(point: Point): ModuleDropTarget | null {
  const instance = api.value;
  const hostEl = rootEl.value;
  if (instance === null || hostEl === null) return null;
  const hostRect = hostEl.getBoundingClientRect();
  if (
    point.x < hostRect.left ||
    point.x > hostRect.right ||
    point.y < hostRect.top ||
    point.y > hostRect.bottom
  ) {
    return null;
  }
  const element = document.elementFromPoint(point.x, point.y);
  if (!(element instanceof Element) || !hostEl.contains(element)) return null;

  const groupEl = element.closest('.dv-groupview');
  if (!(groupEl instanceof HTMLElement)) return null;
  const group =
    instance.groups.find((candidate) => candidate.element === groupEl) ??
    instance.groups.find((candidate) => candidate.element.contains(element));
  if (group === undefined) return null;

  const hostForRects = {
    left: hostRect.left,
    top: hostRect.top,
    width: hostRect.width,
    height: hostRect.height,
  };

  const strip = groupEl.querySelector('.dv-tabs-and-actions-container');
  if (strip instanceof HTMLElement && strip.contains(element)) {
    const axis = group.api.getHeaderPosition() === 'left' || group.api.getHeaderPosition() === 'right' ? 'y' : 'x';
    const tabElements = Array.from(strip.querySelectorAll('.dv-tab')).filter(
      (node): node is HTMLElement => node instanceof HTMLElement,
    );
    const tabs = tabElements.map((tab) => {
      const rect = tab.getBoundingClientRect();
      return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
    });
    const stripRect = strip.getBoundingClientRect();
    const index = tabInsertIndex(tabs, axis === 'x' ? point.x : point.y, axis);
    const indicator = tabIndicator(
      tabs,
      index,
      { left: stripRect.left, top: stripRect.top, width: stripRect.width, height: stripRect.height },
      axis,
    );
    return {
      groupId: group.id,
      direction: 'within',
      tabIndex: index,
      indicator: { ...toHostRectFromIndicator(indicator, hostForRects), kind: 'tab' },
    };
  }

  const content = groupEl.querySelector('.dv-content-container');
  const rectEl = content instanceof HTMLElement ? content : groupEl;
  const viewRect = rectEl.getBoundingClientRect();
  const direction = splitDirection(
    { left: viewRect.left, top: viewRect.top, width: viewRect.width, height: viewRect.height },
    point,
  );
  const indicator = groupIndicator(toHostRect(viewRect, hostForRects), direction);
  return { groupId: group.id, direction, indicator };
}

function toHostRectFromIndicator(
  rect: { left: number; top: number; width: number; height: number },
  host: Rect,
): Rect {
  return {
    left: rect.left - host.left,
    top: rect.top - host.top,
    width: rect.width,
    height: rect.height,
  };
}

function placementFor(target: ModuleDropTarget): DockPlacement | undefined {
  const instance = api.value;
  if (instance === null) return undefined;
  if (!instance.groups.some((group) => group.id === target.groupId)) return undefined;
  return {
    referenceGroup: target.groupId,
    direction: target.direction,
    ...(target.tabIndex !== undefined ? { index: target.tabIndex } : {}),
  };
}

/** Adds any catalog item at an explicit workspace position. */
function addCatalogModule(module: CatalogModule, target: ModuleDropTarget | null): void {
  const instance = api.value;
  if (instance === null) return;
  const placement = target === null ? undefined : placementFor(target);
  try {
    if (module.kind === 'extension') {
      addExtension(module, appContext.extensions?.configFor(module), placement);
      return;
    }
    const ids = instance.panels.map((panel) => panel.id);
    const instanceId = nextInstanceId(module.moduleType, ids);
    const suffix = instanceId.slice(instanceId.indexOf('@') + 1);
    const params: BuiltinModuleParams = { moduleType: module.moduleType, instanceId };
    instance.addPanel({
      id: instanceId,
      component: 'module',
      title: `${MODULE_TITLES[module.moduleType]} · ${suffix}`,
      params,
      ...(placement !== undefined ? { position: placement } : {}),
    });
    instance.getPanel(instanceId)?.api.setActive();
  } catch (error) {
    showNotice(
      `Could not add ${module.name}: ${error instanceof Error ? error.message : 'unknown error'}`,
      'warn',
      9000,
    );
  }
}

/** Starts pointer-driven catalog → workspace docking. */
function beginModuleDrag(module: CatalogModule, event: PointerEvent): void {
  if (rootEl.value === null) return;
  if (module.kind === 'extension' && !module.loadable) return;
  cancelModuleDrag?.();
  const preview = dragPreviewFor(module);
  dragPreview.value = preview;
  dropTarget.value = null;
  cancelModuleDrag = beginCatalogDrag({
    preview,
    startEvent: event,
    resolve: resolveDropTarget,
    onActivate: () => {
      emit('moduleDragStart');
    },
    onMove: (_point, target) => {
      dropTarget.value = target;
    },
    onDrop: (target) => {
      addCatalogModule(module, target);
      endModuleDrag(true);
    },
    onCancel: () => {
      endModuleDrag(false);
    },
  });
}

function endModuleDrag(dropped: boolean): void {
  cancelModuleDrag = null;
  dragPreview.value = null;
  dropTarget.value = null;
  emit('moduleDragEnd', dropped);
}

function cancelActiveModuleDrag(): void {
  const cancel = cancelModuleDrag;
  cancelModuleDrag = null;
  cancel?.();
  dragPreview.value = null;
  dropTarget.value = null;
}

function popoutNotice(outcome: PopoutOutcome): void {
  const label = outcome.status === 'no-active-panel' ? 'module' : (outcome.title ?? outcome.panelId);
  switch (outcome.status) {
    case 'detached':
      showNotice(
        `Detached “${label}” into a popout window. The layout keeps the panel; closing the window docks it back.`,
        'info',
        7000,
      );
      break;
    case 'blocked':
      showNotice(
        `Popout was blocked by the window manager; “${label}” stays docked in the dashboard.`,
        'warn',
        9000,
      );
      break;
    case 'error':
      showNotice(`Popout failed: ${outcome.message}; the panel stays docked.`, 'warn', 9000);
      break;
    case 'no-active-panel':
      showNotice('No active module to pop out.', 'warn', 6000);
      break;
  }
}

async function popoutActive(instance: DockviewApi): Promise<void> {
  // `DockviewApi.addPopoutGroup` resolves false when the popout module is
  // unavailable and rejects on a refused/scriptable-blocked window; the helper
  // normalises both into an outcome so the panel always stays recoverable.
  const outcome = await popoutActivePanel(instance as unknown as PopoutCapableApi);
  popoutNotice(outcome);
}

function perform(action: WorkspaceAction): void {
  const instance = api.value;
  if (instance === null) return;
  try {
    switch (action) {
    case 'reset': {
      resetWorkspace(instance);
      showNotice('Canonical workspace restored. Your previous layout was discarded.', 'info', 8000);
      break;
    }
    case 'float': {
      const active = instance.activePanel;
      if (active === undefined) return;
      instance.addFloatingGroup(active, { x: 64, y: 52, width: 680, height: 420 });
      showNotice('Module floated inside the dashboard window.', 'info', 5000);
      break;
    }
    case 'pop': {
      void popoutActive(instance);
      break;
    }
    case 'maximize': {
      if (instance.hasMaximizedGroup()) {
        instance.exitMaximizedGroup();
      } else {
        const active = instance.activePanel;
        if (active !== undefined) instance.maximizeGroup(active);
      }
      break;
    }
    case 'duplicate': {
      const active = instance.activePanel;
      if (active === undefined || !isModuleParams(active.params)) return;
      const ids = instance.panels.map((panel) => panel.id);
      if (isExtensionModuleParams(active.params)) {
        const instanceId = nextExtensionInstanceId(active.params.extensionId, ids);
        const suffix = instanceId.slice(instanceId.lastIndexOf('@') + 1);
        instance.addPanel({
          id: instanceId,
          component: 'module',
          title: `${active.params.extensionName} · ${suffix}`,
          params: { ...active.params, instanceId },
          position: { referencePanel: active.id, direction: 'within' },
        });
        return;
      }
      if (isBuiltinModuleParams(active.params) && active.params.moduleType === 'fdc3-app') {
        const descriptor = active.params.fdc3App;
        if (descriptor === undefined) return;
        // A duplicate is a distinct approved application instance: a fresh
        // logical instance id, its own frame, MessagePort, channel membership
        // and intent registrations. It must never share the original's id.
        const duplicate = duplicateFdc3Descriptor(
          descriptor,
          (panelId) => instance.getPanel(panelId) !== undefined,
        );
        if (duplicate === null) {
          showNotice('Could not allocate a distinct FDC3 app instance id.', 'warn', 8000);
          return;
        }
        instance.addPanel({
          id: duplicate.panelId,
          component: 'module',
          title: `${descriptor.title} · copy`,
          params: {
            moduleType: 'fdc3-app',
            instanceId: duplicate.panelId,
            fdc3App: duplicate.descriptor,
          },
          renderer: 'always',
          minimumWidth: 520,
          minimumHeight: 360,
          position: { referencePanel: active.id, direction: 'within' },
        });
        instance.getPanel(duplicate.panelId)?.api.setActive();
        return;
      }
      if (isBuiltinModuleParams(active.params) && active.params.moduleType === 'remote-app') {
        const remote = active.params.remote;
        if (remote === undefined) return;
        const panelId = remoteInstanceId(remote.appId, ids);
        instance.addPanel({
          id: panelId,
          component: 'module',
          title: `${remote.title} · copy`,
          params: { moduleType: 'remote-app', instanceId: panelId, remote },
          renderer: 'always',
          minimumWidth: 480,
          minimumHeight: 320,
          position: { referencePanel: active.id, direction: 'within' },
        });
        instance.getPanel(panelId)?.api.setActive();
        return;
      }
      const instanceId = nextInstanceId(active.params.moduleType, ids);
      const suffix = instanceId.slice(instanceId.indexOf('@') + 1);
      instance.addPanel({
        id: instanceId,
        component: 'module',
        title: `${MODULE_TITLES[active.params.moduleType]} · ${suffix}`,
        params: { moduleType: active.params.moduleType, instanceId },
        position: { referencePanel: active.id, direction: 'within' },
      });
      break;
    }
    default:
      break;
    }
  } catch (error) {
    hydrating = false;
    showNotice(
      `Workspace action failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      'warn',
      8000,
    );
  }
}

const stopRequestWatch = watch(
  () => appContext.investigation.panelRequest.value,
  (request) => {
    if (request !== null) activateModule(request.panel);
  },
);

const stopSearchWatch = watch(
  () => appContext.investigation.searchRequest.value,
  () => {
    activateModule('log-tail');
  },
);

const stopAppearanceWatch = watch(
  dockviewTheme,
  (theme) => {
    const instance = api.value;
    if (instance === null) return;
    instance.updateOptions({ theme } as never);
    applyHeaderPositions(instance);
  },
);

/**
 * Drag lifecycle safety net. Dockview owns its pointer drag sources and cleans
 * them up on pointerup/pointercancel; a window focus loss or a removed capture
 * can otherwise leave a drop overlay or ghost behind. We track the gesture and
 * dispatch a matching pointercancel (the pointer sources ignore mismatched ids).
 */
const DOCK_DRAG_SELECTOR =
  '.dv-tab-dragging, .dv-tab--dragging, .dv-resize-container-dragging, .dv-tab-group-chip--dragging, .dv-dragged, .dv-drop-target-selection';
let lastPointerId: number | null = null;
let dockDragActive = false;

function rememberPointer(event: PointerEvent): void {
  lastPointerId = event.pointerId;
}

function clearDockDrag(): void {
  const wasActive = dockDragActive;
  dockDragActive = false;
  // The group created by a drop may have been published while the drag lock
  // was still set; apply the deferred header position now that it is clear.
  if (wasActive && api.value !== null) scheduleHeaderSync(api.value);
}

function cancelDockPointerDrag(): void {
  const visual = document.querySelector(DOCK_DRAG_SELECTOR) !== null;
  if (!dockDragActive && !visual) return;
  dockDragActive = false;
  if (lastPointerId === null || typeof PointerEvent !== 'function') return;
  window.dispatchEvent(
    new PointerEvent('pointercancel', {
      bubbles: true,
      cancelable: true,
      pointerId: lastPointerId,
      pointerType: 'mouse',
    }),
  );
}

function onWorkspaceFocusLoss(): void {
  cancelActiveModuleDrag();
  cancelDockPointerDrag();
}

function onWorkspaceVisibilityChange(): void {
  if (document.visibilityState === 'hidden') onWorkspaceFocusLoss();
}

function onWorkspaceKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    cancelActiveModuleDrag();
    cancelDockPointerDrag();
  }
}

/**
 * Dockview's splitview listens for pointer moves on the sash. When the layout
 * contains sandboxed extension iframes, a fast drag can cross a frame and the
 * sash stops receiving moves. Capturing the pointer on the sash keeps the
 * resize gesture in the parent document without touching iframe isolation.
 */
function onSashPointerDownCapture(event: PointerEvent): void {
  if (event.button !== 0) return;
  const target = event.target;
  if (!(target instanceof Element)) return;
  const sash = target.closest('.dv-sash');
  if (!(sash instanceof HTMLElement)) return;
  if (sash.classList.contains('dv-disabled')) return;
  try {
    sash.setPointerCapture(event.pointerId);
  } catch {
    // Some embedded splitview variants own the capture lifecycle.
  }
}

function onMediaChange(): void {
  mediaReduced.value =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false;
}

onMounted(() => {
  appearanceController.apply();
  window.addEventListener('pointerdown', rememberPointer, true);
  window.addEventListener('pointerdown', onSashPointerDownCapture, true);
  window.addEventListener('pointerup', clearDockDrag, true);
  window.addEventListener('pointercancel', clearDockDrag, true);
  window.addEventListener('blur', onWorkspaceFocusLoss);
  window.addEventListener('keydown', onWorkspaceKeydown, true);
  document.addEventListener('visibilitychange', onWorkspaceVisibilityChange);
  if (mediaQuery !== null) {
    if (typeof mediaQuery.addEventListener === 'function') {
      mediaQuery.addEventListener('change', onMediaChange);
    } else {
      mediaQuery.addListener(onMediaChange);
    }
  }
});

const maximizedLabel = computed(() => (maximized.value ? 'RESTORE' : 'MAX'));

onBeforeUnmount(() => {
  stopRequestWatch();
  stopSearchWatch();
  stopAppearanceWatch();
  cancelActiveModuleDrag();
  window.removeEventListener('pointerdown', rememberPointer, true);
  window.removeEventListener('pointerdown', onSashPointerDownCapture, true);
  window.removeEventListener('pointerup', clearDockDrag, true);
  window.removeEventListener('pointercancel', clearDockDrag, true);
  window.removeEventListener('blur', onWorkspaceFocusLoss);
  window.removeEventListener('keydown', onWorkspaceKeydown, true);
  document.removeEventListener('visibilitychange', onWorkspaceVisibilityChange);
  appContext.workspacePersistence = undefined;
  store.flush();
  for (const disposable of disposables.splice(0)) disposable.dispose();
  if (noticeTimer !== null) {
    clearTimeout(noticeTimer);
    noticeTimer = null;
  }
  if (headerSyncTimer !== null) {
    clearTimeout(headerSyncTimer);
    headerSyncTimer = null;
  }
  if (mediaQuery !== null) {
    if (typeof mediaQuery.removeEventListener === 'function') {
      mediaQuery.removeEventListener('change', onMediaChange);
    } else {
      mediaQuery.removeListener(onMediaChange);
    }
  }
});

defineExpose({
  perform,
  activateModule,
  addExtension,
  beginModuleDrag,
  addCatalogModule,
  openRemoteApp,
  openFdc3App,
  closeFdc3App,
  switchPreset,
  preset,
  snapshotLayout,
  restoreLayout,
  resetLayout: () => {
    const instance = api.value;
    if (instance !== null) resetWorkspace(instance);
  },
  maximizedLabel,
});
</script>

<template>
  <div ref="rootEl" class="workspace-root">
    <!--
      `style` is deliberately inline: DockviewVue renders its own root element
      and does not inherit the parent's scoped-CSS data attribute, so the scoped
      `.dockview-host { height: 100% }` rule never matched and the dock collapsed
      to 0 px (header visible, workspace blank). Attribute fallthrough keeps the
      host sized regardless of scoping.
    -->
    <DockviewVue
      class="dockview-host"
      style="width: 100%; height: 100%; min-height: 0"
      :theme="dockviewTheme"
      :components="components"
      :default-tab-component="tabComponent"
      :dnd-strategy="'pointer'"
      :floating-group-bounds="'boundedWithinViewport'"
      :floating-group-drag-handle="'titlebar'"
      :proportional-layout="true"
      :single-tab-mode="'default'"
      :disable-floating-groups="false"
      @ready="onReady"
    />
    <div v-if="dropTarget !== null" class="module-drop-layer" aria-hidden="true">
      <div
        class="module-drop-indicator"
        :class="`module-drop-indicator--${dropTarget.indicator.kind}`"
        :style="dropIndicatorStyle ?? undefined"
      >
        <span class="module-drop-indicator__label">{{ dropLabel }}</span>
      </div>
    </div>
    <div v-if="notice !== null" class="workspace-notice" :class="`workspace-notice--${noticeTone}`" role="status">
      <span>{{ notice }}</span>
      <button type="button" aria-label="Dismiss notice" @click="dismissNotice">DISMISS</button>
    </div>
  </div>
</template>

<style scoped>
.workspace-root {
  position: relative;
  width: 100%;
  height: 100%;
  min-height: 0;
  background: var(--nai-bg);
}

.dockview-host {
  width: 100%;
  height: 100%;
}

.workspace-notice {
  position: absolute;
  right: var(--nai-space-5);
  bottom: var(--nai-space-5);
  z-index: var(--dv-overlay-z-index, 30);
  display: flex;
  align-items: center;
  gap: var(--nai-space-5);
  max-width: min(620px, 80vw);
  padding: var(--nai-space-4) var(--nai-space-5);
  border: var(--nai-hairline) solid var(--nai-line-strong);
  background: var(--nai-panel);
  box-shadow: var(--nai-shadow);
  font-family: var(--nai-font-ui);
  font-size: var(--nai-font-size-sm);
  animation: notice-in var(--nai-motion-surface) var(--nai-ease-out);
}

.workspace-notice--warn {
  border-left: 2px solid var(--nai-warn);
}

.workspace-notice--info {
  border-left: 2px solid var(--nai-accent);
}

.workspace-notice button {
  flex: 0 0 auto;
  height: 20px;
  padding: 0 var(--nai-space-4);
  border: var(--nai-hairline) solid var(--nai-line);
  background: transparent;
  color: var(--nai-muted);
  font-size: 9px;
  letter-spacing: 0.6px;
}

.workspace-notice button:hover {
  color: var(--nai-accent);
  border-color: var(--nai-accent);
}

@keyframes notice-in {
  from {
    opacity: 0;
    transform: translateY(6px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}
</style>
