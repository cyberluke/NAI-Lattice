/**
 * The Lattice module catalog: built-in analytical modules plus independently
 * installed `nai.module.v1` packages discovered from the host.
 *
 * Installation state is owned by the product installer. Enable/disable and
 * per-module default configuration are profile state (persisted locally), and
 * the UI labels them as such instead of pretending to mutate package files.
 */

import { computed, ref, shallowRef, type ComputedRef } from 'vue';
import { pushHostWorkspaceState } from '../workspace/host-state';
import { MODULE_TYPES, type ModuleType } from '../workspace/schema';
import { MODULE_MANIFESTS } from '../modules/manifests';
import type { ModuleToolbarSpec, ModuleToolbarWidget } from '../modules/spec';
import { LATTICE_VERSION } from '../version';
import type { DirectoryApp } from './contracts';
import { LATTICE_CONTEXTS, LATTICE_INTENTS } from './contracts';
import { firstPartyBrandOverride, type FirstPartyArtworkLayout } from './first-party-branding';
import {
  compareSemver,
  defaultModuleConfig,
  isSdkCompatibleWith,
  validateManifest,
  validateModuleConfig,
  type ExtensionManifest,
  type ManifestValidation,
} from './manifest';

const CATALOG_URL = '/lattice/api/extensions';
const PROFILE_KEY = 'nai.lattice.extensions.profile.v1';
const REFRESH_MS = 30_000;

export interface BuiltinModuleDescriptor {
  kind: 'builtin';
  key: string;
  id: string;
  name: string;
  description: string;
  version: string;
  vendor: { id: string; name: string };
  moduleType: ModuleType;
  intents: string[];
  contexts: { publishes: string[]; subscribes: string[] };
  /** Declarative toolbar projection owned by the module manifest. */
  toolbar?: ModuleToolbarSpec;
  widgets?: ModuleToolbarWidget[];
}

export interface ExtensionIntegrityState {
  verified: boolean;
  filesChecked: number;
  filesDeclared: number;
}

export interface ExtensionPublisherState {
  verified: boolean;
  keyId: string;
  vendorId: string;
  error: string | null;
}

export interface HostExtensionIdentity {
  version: string;
  dashboardVersion: string;
  sdk: { protocol: string; version: number };
  manifestSchema: string;
  capabilities: string[];
  protocolMin: number;
  protocolMax: number;
  storageSchema: number;
}

export interface ExtensionCompatibilityState {
  state: 'compatible' | 'incompatible' | 'unresolved';
  reason: string | null;
  source: 'host';
  hostVersion: string | null;
  requiredHostVersion: string | null;
  sdk: {
    hostProtocol: string | null;
    hostVersion: number | null;
    requiredProtocol: string | null;
    requiredMinVersion: number | null;
  } | null;
  missingCapabilities: string[];
  frontendSdkCompatible: boolean;
}

export interface ExtensionModuleDescriptor {
  kind: 'extension';
  key: string;
  id: string;
  name: string;
  version: string;
  vendor: { id: string; name: string };
  product: string;
  description: string;
  entryUrl: string | null;
  manifest: ExtensionManifest | null;
  validation: ManifestValidation;
  manifestSha256: string | null;
  installedAtUnixMs: number | null;
  integrity: ExtensionIntegrityState;
  publisher: ExtensionPublisherState;
  compatibility: ExtensionCompatibilityState;
  hostLoadable: boolean;
  compatible: boolean;
  enabled: boolean;
  installed: boolean;
  active: boolean;
  recommended: boolean;
  rollbackRetained: boolean;
  loadable: boolean;
  unavailableReason: string | null;
  configDefaults: Record<string, unknown>;
  artworkOverrideUrl: string | null;
  artworkLayoutOverride: FirstPartyArtworkLayout | null;
}

export type CatalogModule = BuiltinModuleDescriptor | ExtensionModuleDescriptor;

interface ProfileState {
  /** Explicit module-level active version; absent means "recommended". */
  active: Record<string, string>;
  disabled: Record<string, boolean>;
  configs: Record<string, Record<string, unknown>>;
}

interface HostCatalogModule {
  id?: unknown;
  version?: unknown;
  name?: unknown;
  vendor?: unknown;
  product?: unknown;
  entryUrl?: unknown;
  manifestSha256?: unknown;
  installedAtUnixMs?: unknown;
  loadable?: unknown;
  error?: unknown;
  integrity?: unknown;
  publisher?: unknown;
  compatibility?: unknown;
  identity?: unknown;
  manifest?: unknown;
}

const BUILTIN_INTENTS: Partial<Record<ModuleType, string[]>> = {
  traces: [LATTICE_INTENTS.inspectTrace],
  'execution-chain': [LATTICE_INTENTS.inspectExecutionChain],
  host: [LATTICE_INTENTS.showResourceUtilization],
  'markets-watchlist': [LATTICE_INTENTS.viewQuote],
  'markets-chart': [LATTICE_INTENTS.viewChart],
  'markets-company': [LATTICE_INTENTS.viewInstrument],
  'markets-news': [LATTICE_INTENTS.viewNews],
  'markets-research': [LATTICE_INTENTS.viewResearch, LATTICE_INTENTS.researchInstrument],
};

const DEFAULT_CONTEXTS = {
  publishes: [LATTICE_CONTEXTS.trace, LATTICE_CONTEXTS.component, LATTICE_CONTEXTS.timeRange],
  subscribes: [LATTICE_CONTEXTS.trace, LATTICE_CONTEXTS.timeRange],
};

const BUILTIN_CONTEXTS: Partial<
  Record<ModuleType, { publishes: string[]; subscribes: string[] }>
> = {
  'lusi-aiops': { publishes: [], subscribes: [] },
  'interop-directory': { publishes: [], subscribes: [] },
  'interop-inspector': { publishes: [], subscribes: [] },
  'remote-app': { publishes: [], subscribes: [] },
  'fdc3-app': { publishes: [], subscribes: [] },
  'markets-watchlist': {
    publishes: ['fdc3.instrument'],
    subscribes: ['fdc3.instrument'],
  },
  'markets-chart': { publishes: [], subscribes: ['fdc3.instrument'] },
  'markets-company': { publishes: ['fdc3.organization'], subscribes: ['fdc3.instrument'] },
  'markets-news': { publishes: [], subscribes: ['fdc3.instrument'] },
  'markets-research': {
    publishes: [LATTICE_CONTEXTS.npilotResearch],
    subscribes: ['fdc3.instrument'],
  },
};

/**
 * Remote/approved FDC3 apps are launched from the directory, not as blank
 * panels. `lusi-aiops` is a legacy builtin renderer retained only so old saved
 * layouts keep validating; the advertised surface is the signed
 * `nai.lusi.aiops` extension. WorkspaceDock migrates those panels on load.
 */
const HIDDEN_BUILTINS = new Set<ModuleType>(['remote-app', 'fdc3-app', 'lusi-aiops']);
const BUILTINS: BuiltinModuleDescriptor[] = MODULE_TYPES.filter(
  (moduleType) => !HIDDEN_BUILTINS.has(moduleType),
).map((moduleType): BuiltinModuleDescriptor => {
  const manifest = MODULE_MANIFESTS[moduleType];
  return {
    kind: 'builtin',
    key: `builtin:${moduleType}`,
    id: manifest.id,
    name: manifest.name,
    description: manifest.description,
    version: LATTICE_VERSION,
    vendor: manifest.vendor,
    moduleType,
    intents: BUILTIN_INTENTS[moduleType] ?? [],
    contexts: BUILTIN_CONTEXTS[moduleType] ?? DEFAULT_CONTEXTS,
    ...(manifest.toolbar !== undefined
      ? { toolbar: manifest.toolbar, widgets: manifest.toolbar.widgets }
      : {}),
  };
});

/**
 * The remote app host is a built-in app (so the directory can open a panel via
 * the normal hub open-on-demand path) but not a catalog row: it is meaningful
 * only with a validated remote descriptor.
 */
const REMOTE_APP_DIRECTORY: DirectoryApp = {
  appId: 'nai.lattice.remote-app',
  name: 'Remote FDC3 App',
  title: 'Remote FDC3 App',
  version: LATTICE_VERSION,
  vendor: { id: 'nanotrik', name: 'NANOTRIK.AI' },
  kind: 'builtin',
  moduleType: 'remote-app',
  intents: [],
  contexts: { publishes: [LATTICE_CONTEXTS.remoteApp], subscribes: [] },
  capabilities: [],
  available: true,
};

/** Approved interoperable FDC3 apps are opened from the directory, never as a
 *  blank catalog panel and never through the signed-extension profile. */
const FDC3_WEB_APP_DIRECTORY: DirectoryApp = {
  appId: 'nai.lattice.fdc3-app',
  name: 'Approved FDC3 App',
  title: 'Approved FDC3 App',
  version: LATTICE_VERSION,
  vendor: { id: 'nanotrik', name: 'NANOTRIK.AI' },
  kind: 'builtin',
  moduleType: 'fdc3-app',
  intents: [],
  contexts: { publishes: [LATTICE_CONTEXTS.fdc3App], subscribes: [] },
  capabilities: [],
  available: true,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function moduleKey(id: string, version: string): string {
  return `${id}@${version}`;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function parseHostIdentity(raw: unknown): HostExtensionIdentity | null {
  if (!isRecord(raw)) return null;
  const version = asString(raw['version']);
  if (version.length === 0) return null;
  const sdk = isRecord(raw['sdk']) ? raw['sdk'] : {};
  return {
    version,
    dashboardVersion: asString(raw['dashboardVersion']),
    sdk: {
      protocol: asString(sdk['protocol']),
      version: asFiniteNumber(sdk['version']) ?? 0,
    },
    manifestSchema: asString(raw['manifestSchema']),
    capabilities: asStringArray(raw['capabilities']),
    protocolMin: asFiniteNumber(raw['protocolMin']) ?? 0,
    protocolMax: asFiniteNumber(raw['protocolMax']) ?? 0,
    storageSchema: asFiniteNumber(raw['storageSchema']) ?? 0,
  };
}

function parseCompatibility(
  raw: unknown,
  manifest: ExtensionManifest | null,
  host: HostExtensionIdentity | null,
): ExtensionCompatibilityState {
  const frontendSdkCompatible = manifest !== null && isSdkCompatibleWith(manifest);
  if (!isRecord(raw)) {
    return {
      state: 'unresolved',
      reason: 'native host did not publish a compatibility decision',
      source: 'host',
      hostVersion: host?.version ?? null,
      requiredHostVersion: manifest?.minLatticeVersion ?? null,
      sdk: null,
      missingCapabilities: [],
      frontendSdkCompatible,
    };
  }
  const stateRaw = asString(raw['state']);
  const state: ExtensionCompatibilityState['state'] =
    stateRaw === 'compatible' || stateRaw === 'incompatible' || stateRaw === 'unresolved'
      ? stateRaw
      : 'unresolved';
  const sdkRaw = isRecord(raw['sdk']) ? raw['sdk'] : null;
  return {
    state,
    reason: asString(raw['reason']) || null,
    source: 'host',
    hostVersion: asString(raw['hostVersion']) || null,
    requiredHostVersion: asString(raw['requiredHostVersion']) || null,
    sdk:
      sdkRaw === null
        ? null
        : {
            hostProtocol: asString(sdkRaw['hostProtocol']) || null,
            hostVersion: asFiniteNumber(sdkRaw['hostVersion']),
            requiredProtocol: asString(sdkRaw['requiredProtocol']) || null,
            requiredMinVersion: asFiniteNumber(sdkRaw['requiredMinVersion']),
          },
    missingCapabilities: asStringArray(raw['missingCapabilities']),
    frontendSdkCompatible,
  };
}

function emptyProfile(): ProfileState {
  return { active: {}, disabled: {}, configs: {} };
}

function loadProfile(): ProfileState {
  if (typeof localStorage === 'undefined') return emptyProfile();
  try {
    const raw = localStorage.getItem(PROFILE_KEY);
    if (raw === null) return emptyProfile();
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return emptyProfile();
    const active = isRecord(parsed['active']) ? parsed['active'] : {};
    const disabled = isRecord(parsed['disabled']) ? parsed['disabled'] : {};
    const configs = isRecord(parsed['configs']) ? parsed['configs'] : {};
    const safeActive: Record<string, string> = {};
    for (const [id, version] of Object.entries(active)) {
      if (typeof version === 'string' && version.length > 0) safeActive[id] = version;
    }
    const safeDisabled: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(disabled)) {
      if (typeof value === 'boolean') safeDisabled[key] = value;
    }
    const safeConfigs: Record<string, Record<string, unknown>> = {};
    for (const [key, value] of Object.entries(configs)) {
      if (isRecord(value)) safeConfigs[key] = value as Record<string, unknown>;
    }
    return { active: safeActive, disabled: safeDisabled, configs: safeConfigs };
  } catch {
    return emptyProfile();
  }
}

function toDescriptor(
  raw: HostCatalogModule,
  profile: ProfileState,
  host: HostExtensionIdentity | null,
): ExtensionModuleDescriptor {
  const id = asString(raw.id);
  const version = asString(raw.version);
  const key = moduleKey(id, version);
  const brand = firstPartyBrandOverride(id);
  const validation = validateManifest(raw.manifest);
  const manifest = validation.ok ? validation.manifest : null;
  const hostLoadable = raw.loadable === true;
  const hostError = asString(raw.error);
  const integrityRaw = isRecord(raw.integrity) ? raw.integrity : {};
  const integrity: ExtensionIntegrityState = {
    verified: integrityRaw['verified'] === true,
    filesChecked: typeof integrityRaw['filesChecked'] === 'number' ? integrityRaw['filesChecked'] : 0,
    filesDeclared: typeof integrityRaw['filesDeclared'] === 'number' ? integrityRaw['filesDeclared'] : 0,
  };
  const publisherRaw = isRecord(raw.publisher) ? raw.publisher : {};
  const publisher: ExtensionPublisherState = {
    verified: publisherRaw['verified'] === true,
    keyId: asString(publisherRaw['keyId']),
    vendorId: asString(publisherRaw['vendorId']),
    error: typeof publisherRaw['error'] === 'string' ? publisherRaw['error'] : null,
  };
  const compatibility = parseCompatibility(raw.compatibility, manifest, host);
  const compatible =
    compatibility.state === 'compatible' && compatibility.frontendSdkCompatible;
  const enabled = profile.disabled[key] !== true;
  const vendorRaw = isRecord(raw.vendor)
    ? raw.vendor
    : manifest !== null
      ? manifest.vendor
      : { id: '', name: '' };
  const vendor = {
    id: asString((vendorRaw as Record<string, unknown>)['id']),
    name: asString((vendorRaw as Record<string, unknown>)['name']),
  };
  const unavailableReason =
    compatibility.state === 'incompatible'
      ? compatibility.reason || 'package is incompatible with this host'
      : compatibility.state === 'unresolved'
        ? compatibility.reason || 'host compatibility is unresolved'
        : !compatibility.frontendSdkCompatible
          ? 'frontend SDK does not support this extension requirement'
          : !hostLoadable
            ? hostError || 'package failed host validation'
            : !validation.ok
              ? `manifest invalid: ${validation.errors[0] ?? 'unknown error'}`
              : !enabled
                ? 'disabled in this dashboard profile'
                : null;
  return {
    kind: 'extension',
    key,
    id,
    version,
    name: brand?.name ?? (asString(raw.name) || manifest?.name || id || 'Unnamed extension'),
    vendor,
    product: asString(raw.product) || manifest?.product || '',
    description: brand?.description ?? manifest?.description ?? '',
    entryUrl: typeof raw.entryUrl === 'string' ? raw.entryUrl : null,
    manifest,
    validation,
    manifestSha256: typeof raw.manifestSha256 === 'string' ? raw.manifestSha256 : null,
    installedAtUnixMs:
      typeof raw.installedAtUnixMs === 'number' ? raw.installedAtUnixMs : null,
    integrity,
    publisher,
    compatibility,
    hostLoadable,
    compatible,
    enabled,
    installed: true,
    active: false,
    recommended: false,
    rollbackRetained: false,
    loadable: hostLoadable && compatible && validation.ok && enabled,
    unavailableReason,
    configDefaults: manifest !== null ? defaultModuleConfig(manifest) : {},
    artworkOverrideUrl: brand?.artworkUrl ?? null,
    artworkLayoutOverride: brand?.layout ?? null,
  };
}

export class ExtensionCatalog {
  readonly catalogState = ref<'idle' | 'loading' | 'ready' | 'error'>('idle');
  readonly rootState = ref<'unknown' | 'ready' | 'missing' | 'unreadable' | 'unavailable'>('unknown');
  readonly error = ref<string | null>(null);
  readonly fetchedAt = ref<number | null>(null);
  readonly builtins = shallowRef<readonly BuiltinModuleDescriptor[]>(BUILTINS);
  readonly extensions = shallowRef<readonly ExtensionModuleDescriptor[]>([]);
  readonly host = shallowRef<HostExtensionIdentity | null>(null);
  readonly modules: ComputedRef<readonly CatalogModule[]> = computed(() => [
    ...this.builtins.value,
    ...this.extensions.value,
  ]);
  readonly loadableExtensions: ComputedRef<readonly ExtensionModuleDescriptor[]> = computed(() =>
    this.extensions.value.filter((module) => module.loadable),
  );

  private profile: ProfileState = loadProfile();
  private readonly fetchImpl: typeof fetch | null;
  private generation = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private coldAttempts = 0;

  constructor(options: { fetchImpl?: typeof fetch } = {}) {
    this.fetchImpl =
      options.fetchImpl ??
      (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  }

  start(): void {
    if (this.timer !== null) return;
    void this.refresh();
    this.timer = setInterval(() => {
      void this.refresh();
    }, REFRESH_MS);
  }

  dispose(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  async refresh(): Promise<void> {
    if (this.fetchImpl === null) {
      this.catalogState.value = 'error';
      this.error.value = 'fetch is unavailable in this runtime';
      return;
    }
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const generation = ++this.generation;
    this.catalogState.value = this.fetchedAt.value === null ? 'loading' : 'ready';
    try {
      const response = await this.fetchImpl(CATALOG_URL, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        credentials: 'same-origin',
      });
      if (!response.ok) throw new Error(`catalog request failed: HTTP ${response.status}`);
      const payload: unknown = await response.json();
      if (!isRecord(payload)) throw new Error('catalog returned an unexpected payload');
      const schema = payload['schema'];
      if (schema !== 'nai.extensions.catalog.v1') {
        throw new Error(`unsupported catalog schema: ${String(schema)}`);
      }
      const rawModules = Array.isArray(payload['modules']) ? payload['modules'] : [];
      const state = asString(payload['state']);
      const host = parseHostIdentity(payload['host']);
      if (generation !== this.generation) return;
      this.host.value = host;
      this.rootState.value =
        state === 'ready' || state === 'missing' || state === 'unreadable' || state === 'unavailable'
          ? state
          : 'unknown';
      this.extensions.value = this.applyLifecycle(
        rawModules
          .filter(isRecord)
          .map((entry) => toDescriptor(entry as HostCatalogModule, this.profile, host))
          .filter((entry) => entry.id.length > 0 && entry.version.length > 0),
      );
      this.catalogState.value = 'ready';
      this.error.value = null;
      this.fetchedAt.value = Date.now();
      this.coldAttempts = 0;
    } catch (error) {
      if (generation !== this.generation) return;
      // A just-started host can refuse or abort the first request while it is
      // binding its control endpoint. Keep the built-in catalog visible and
      // retry quietly before treating this as a real catalog failure.
      if (this.fetchedAt.value === null && this.coldAttempts < 2) {
        this.coldAttempts += 1;
        this.catalogState.value = 'loading';
        this.error.value = null;
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          void this.refresh();
        }, 700 * this.coldAttempts);
        return;
      }
      this.catalogState.value = 'error';
      this.error.value = error instanceof Error ? error.message : 'catalog request failed';
    }
  }

  isEnabled(module: ExtensionModuleDescriptor): boolean {
    return this.profile.disabled[module.key] !== true;
  }

  setEnabled(module: ExtensionModuleDescriptor, enabled: boolean): void {
    if (enabled) delete this.profile.disabled[module.key];
    else this.profile.disabled[module.key] = true;
    this.persist();
    this.remap();
  }

  configFor(module: ExtensionModuleDescriptor): Record<string, unknown> {
    if (module.manifest === null) return {};
    const stored = this.profile.configs[module.key];
    if (stored === undefined) return defaultModuleConfig(module.manifest);
    const validated = validateModuleConfig(module.manifest, stored);
    return validated.ok ? validated.config : defaultModuleConfig(module.manifest);
  }

  setConfig(module: ExtensionModuleDescriptor, config: unknown): string | null {
    if (module.manifest === null) return 'module manifest is invalid';
    const validated = validateModuleConfig(module.manifest, config);
    if (!validated.ok) return validated.errors[0] ?? 'invalid configuration';
    this.profile.configs[module.key] = validated.config;
    this.persist();
    this.remap();
    return null;
  }

  /** Runtime app directory used by the local FDC3 hub. */
  directoryApps(): DirectoryApp[] {
    const builtins: DirectoryApp[] = this.builtins.value.map((module) => ({
      appId: module.id,
      name: module.name,
      title: module.name,
      version: module.version,
      vendor: module.vendor,
      kind: 'builtin',
      moduleType: module.moduleType,
      intents: [...module.intents],
      contexts: module.contexts,
      capabilities: [],
      available: true,
    })    );
    const extensions: DirectoryApp[] = [];
    const seen = new Set<string>();
    for (const module of this.extensions.value) {
      if (seen.has(module.id) || !module.active) continue;
      seen.add(module.id);
      extensions.push({
        appId: module.id,
        name: module.name,
        title: module.name,
        version: LATTICE_VERSION,
        vendor: module.vendor,
        kind: 'extension',
        moduleVersion: module.version,
        intents: module.manifest?.fdc3.intents.handles ?? [],
        contexts: module.manifest?.fdc3.contexts ?? { publishes: [], subscribes: [] },
        capabilities: module.manifest?.capabilities ?? [],
        available: module.loadable,
        ...(module.unavailableReason !== null
          ? { unavailableReason: module.unavailableReason }
          : {}),
      });
    }
    return [
      ...builtins,
      REMOTE_APP_DIRECTORY,
      FDC3_WEB_APP_DIRECTORY,
      ...extensions,
    ];
  }

  versionsFor(id: string): ExtensionModuleDescriptor[] {
    return this.extensions.value
      .filter((module) => module.id === id)
      .sort((left, right) => compareSemver(right.version, left.version));
  }

  recommendedVersionFor(id: string): ExtensionModuleDescriptor | undefined {
    return this.versionsFor(id).find((module) => module.loadable);
  }

  activeVersionFor(id: string): ExtensionModuleDescriptor | undefined {
    const pinned = this.profile.active[id];
    if (pinned !== undefined) {
      const exact = this.findExtension(id, pinned);
      if (exact?.loadable === true) return exact;
    }
    return this.recommendedVersionFor(id);
  }

  setActiveVersion(id: string, version: string): string | null {
    const target = this.findExtension(id, version);
    if (target === undefined) return 'version is not installed';
    if (!target.loadable) return target.unavailableReason ?? 'version is not loadable';
    this.profile.active[id] = version;
    this.persist();
    this.remap();
    return null;
  }

  /** Newer loadable version that should be offered for an explicitly pinned panel. */
  recommendedUpgradeFor(id: string, pinnedVersion: string): ExtensionModuleDescriptor | undefined {
    const target = this.recommendedVersionFor(id);
    if (target === undefined || target.version === pinnedVersion) return undefined;
    return compareSemver(target.version, pinnedVersion) > 0 ? target : undefined;
  }

  rollbackVersionFor(id: string, currentVersion: string): ExtensionModuleDescriptor | undefined {
    return this.versionsFor(id).find(
      (module) => module.loadable && compareSemver(module.version, currentVersion) < 0,
    );
  }

  migrateConfigFor(
    target: ExtensionModuleDescriptor,
    config: Record<string, unknown>,
  ): Record<string, unknown> {
    if (target.manifest === null) return { ...config };
    const manifest = target.manifest;
    const defaults = defaultModuleConfig(manifest);
    const properties = manifest.config?.schema.properties ?? {};
    const next: Record<string, unknown> = { ...defaults };
    for (const [key, value] of Object.entries(config)) {
      if (!(key in properties)) continue;
      const validated = validateModuleConfig(manifest, { ...defaults, [key]: value });
      if (validated.ok) next[key] = validated.config[key];
    }
    return next;
  }

  findExtension(id: string, version: string): ExtensionModuleDescriptor | undefined {
    return this.extensions.value.find(
      (module) => module.id === id && module.version === version,
    );
  }

  findExtensionById(id: string): ExtensionModuleDescriptor | undefined {
    return this.activeVersionFor(id);
  }

  findBuiltin(moduleType: ModuleType): BuiltinModuleDescriptor | undefined {
    return this.builtins.value.find((module) => module.moduleType === moduleType);
  }

  private applyLifecycle(
    list: readonly ExtensionModuleDescriptor[],
  ): readonly ExtensionModuleDescriptor[] {
    const groups = new Map<string, ExtensionModuleDescriptor[]>();
    for (const module of list) {
      const group = groups.get(module.id) ?? [];
      group.push(module);
      groups.set(module.id, group);
    }
    const result: ExtensionModuleDescriptor[] = [];
    for (const [id, group] of groups) {
      const sorted = [...group].sort((left, right) =>
        compareSemver(right.version, left.version),
      );
      const explicit = this.profile.active[id];
      const active =
        sorted.find((module) => module.version === explicit && module.loadable) ??
        sorted.find((module) => module.loadable);
      const recommended = sorted.find((module) => module.loadable);
      for (const module of group) {
        result.push({
          ...module,
          active: active?.key === module.key,
          recommended: recommended?.key === module.key,
          rollbackRetained:
            active !== undefined &&
            module.key !== active.key &&
            compareSemver(module.version, active.version) < 0,
        });
      }
    }
    return result;
  }

  private remap(): void {
    // Re-derive descriptor flags (enabled/loadable/reason) from the persisted
    // profile without a network round-trip.
    const current = this.extensions.value.map((module) => {
      const raw: HostCatalogModule = {
        id: module.id,
        version: module.version,
        name: module.name,
        vendor: module.vendor,
        product: module.product,
        entryUrl: module.entryUrl,
        manifestSha256: module.manifestSha256,
        installedAtUnixMs: module.installedAtUnixMs,
        loadable: module.hostLoadable,
        error: module.validation.ok ? module.unavailableReason : null,
        integrity: module.integrity,
        publisher: module.publisher,
        compatibility: module.compatibility,
        manifest: module.manifest,
      };
      return toDescriptor(raw, this.profile, this.host.value);
    });
    this.extensions.value = this.applyLifecycle(current);
  }

  private persist(notifyHost = true): void {
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem(PROFILE_KEY, JSON.stringify(this.profile));
      } catch {
        // Profile persistence is best-effort; the in-memory state still applies.
      }
    }
    if (notifyHost) {
      void pushHostWorkspaceState({ extensionProfile: this.profile });
    }
  }

  hasLocalProfile(): boolean {
    if (typeof localStorage === 'undefined') return false;
    try {
      return localStorage.getItem(PROFILE_KEY) !== null;
    } catch {
      return false;
    }
  }

  exportProfile(): ProfileState {
    return this.profile;
  }

  hydrateProfileFromHost(raw: unknown): boolean {
    if (!isRecord(raw) || this.hasLocalProfile()) return false;
    const active = isRecord(raw['active']) ? raw['active'] : {};
    const disabled = isRecord(raw['disabled']) ? raw['disabled'] : {};
    const configs = isRecord(raw['configs']) ? raw['configs'] : {};
    const safeActive: Record<string, string> = {};
    for (const [id, version] of Object.entries(active)) {
      if (typeof version === 'string' && version.length > 0) safeActive[id] = version;
    }
    const safeDisabled: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(disabled)) {
      if (typeof value === 'boolean') safeDisabled[key] = value;
    }
    const safeConfigs: Record<string, Record<string, unknown>> = {};
    for (const [key, value] of Object.entries(configs)) {
      if (isRecord(value)) safeConfigs[key] = value as Record<string, unknown>;
    }
    if (
      Object.keys(safeActive).length === 0 &&
      Object.keys(safeDisabled).length === 0 &&
      Object.keys(safeConfigs).length === 0
    ) {
      return false;
    }
    this.profile = { active: safeActive, disabled: safeDisabled, configs: safeConfigs };
    this.persist(false);
    this.remap();
    return true;
  }
}
