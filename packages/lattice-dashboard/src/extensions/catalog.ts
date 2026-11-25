/**
 * The Lattice module catalog: built-in analytical modules plus independently
 * installed `nai.module.v1` packages discovered from the host.
 *
 * Installation state is owned by the product installer. Enable/disable and
 * per-module default configuration are profile state (persisted locally), and
 * the UI labels them as such instead of pretending to mutate package files.
 */

import { computed, ref, shallowRef, type ComputedRef } from 'vue';
import { MODULE_TITLES, MODULE_TYPES, type ModuleType } from '../workspace/schema';
import { LATTICE_VERSION } from '../version';
import type { DirectoryApp } from './contracts';
import { LATTICE_INTENTS } from './contracts';
import {
  defaultModuleConfig,
  isCompatibleWith,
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
  hostLoadable: boolean;
  compatible: boolean;
  enabled: boolean;
  loadable: boolean;
  unavailableReason: string | null;
  configDefaults: Record<string, unknown>;
}

export type CatalogModule = BuiltinModuleDescriptor | ExtensionModuleDescriptor;

interface ProfileState {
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
  manifest?: unknown;
}

const BUILTIN_DESCRIPTIONS: Record<ModuleType, string> = {
  'log-tail': 'Live bounded observability stream with honest gap reporting.',
  overview: 'Workspace state, stream health and investigation summary.',
  traces: 'Request→response correlation and trace focus.',
  errors: 'Error and warning intelligence over the current window.',
  discover: 'Server-side historical discovery with facets and paging.',
  topology: 'Component interaction graph from the shared trace window.',
  health: 'Runtime, ledger and subsystem health.',
  storage: 'Retention, pruning and pinned runtime evidence.',
  components: 'Per-component activity and severity distribution.',
  host: 'Host, GPU and accelerator telemetry.',
  'execution-chain': 'Explicit span graph, waterfall and call tree.',
};

const BUILTIN_INTENTS: Partial<Record<ModuleType, string[]>> = {
  traces: [LATTICE_INTENTS.inspectTrace],
  'execution-chain': [LATTICE_INTENTS.inspectExecutionChain],
  host: [LATTICE_INTENTS.showResourceUtilization],
};

const BUILTIN_CONTEXT_TYPES = {
  publishes: ['nai.lattice.trace', 'nai.lattice.component', 'nai.lattice.time-range'],
  subscribes: ['nai.lattice.trace', 'nai.lattice.time-range'],
};

const BUILTINS: BuiltinModuleDescriptor[] = MODULE_TYPES.map((moduleType) => ({
  kind: 'builtin',
  key: `builtin:${moduleType}`,
  id: `nai.lattice.${moduleType}`,
  name: MODULE_TITLES[moduleType],
  description: BUILTIN_DESCRIPTIONS[moduleType],
  version: LATTICE_VERSION,
  vendor: { id: 'nanotrik', name: 'NANOTRIK.AI' },
  moduleType,
  intents: BUILTIN_INTENTS[moduleType] ?? [],
  contexts: BUILTIN_CONTEXT_TYPES,
}));

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function moduleKey(id: string, version: string): string {
  return `${id}@${version}`;
}

function emptyProfile(): ProfileState {
  return { disabled: {}, configs: {} };
}

function loadProfile(): ProfileState {
  if (typeof localStorage === 'undefined') return emptyProfile();
  try {
    const raw = localStorage.getItem(PROFILE_KEY);
    if (raw === null) return emptyProfile();
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return emptyProfile();
    const disabled = isRecord(parsed['disabled']) ? parsed['disabled'] : {};
    const configs = isRecord(parsed['configs']) ? parsed['configs'] : {};
    const safeDisabled: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(disabled)) {
      if (typeof value === 'boolean') safeDisabled[key] = value;
    }
    const safeConfigs: Record<string, Record<string, unknown>> = {};
    for (const [key, value] of Object.entries(configs)) {
      if (isRecord(value)) safeConfigs[key] = value as Record<string, unknown>;
    }
    return { disabled: safeDisabled, configs: safeConfigs };
  } catch {
    return emptyProfile();
  }
}

function toDescriptor(raw: HostCatalogModule, profile: ProfileState): ExtensionModuleDescriptor {
  const id = asString(raw.id);
  const version = asString(raw.version);
  const key = moduleKey(id, version);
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
  const compatible = manifest !== null && isCompatibleWith(manifest, LATTICE_VERSION);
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
  const unavailableReason = !hostLoadable
    ? hostError || 'package failed host validation'
    : !publisher.verified
      ? `publisher signature not trusted: ${publisher.error ?? publisher.keyId ?? 'missing'}`
      : !validation.ok
        ? `manifest invalid: ${validation.errors[0] ?? 'unknown error'}`
        : !compatible
          ? manifest === null
            ? 'extension manifest is unavailable'
            : `requires NAI Lattice ${manifest.minLatticeVersion} or newer`
          : !enabled
            ? 'disabled in this dashboard profile'
            : null;
  return {
    kind: 'extension',
    key,
    id,
    version,
    name: asString(raw.name) || manifest?.name || id || 'Unnamed extension',
    vendor,
    product: asString(raw.product) || manifest?.product || '',
    description: manifest?.description ?? '',
    entryUrl: typeof raw.entryUrl === 'string' ? raw.entryUrl : null,
    manifest,
    validation,
    manifestSha256: typeof raw.manifestSha256 === 'string' ? raw.manifestSha256 : null,
    installedAtUnixMs:
      typeof raw.installedAtUnixMs === 'number' ? raw.installedAtUnixMs : null,
    integrity,
    publisher,
    hostLoadable,
    compatible,
    enabled,
    loadable: hostLoadable && publisher.verified && validation.ok && compatible && enabled,
    unavailableReason,
    configDefaults: manifest !== null ? defaultModuleConfig(manifest) : {},
  };
}

export class ExtensionCatalog {
  readonly catalogState = ref<'idle' | 'loading' | 'ready' | 'error'>('idle');
  readonly rootState = ref<'unknown' | 'ready' | 'missing' | 'unreadable' | 'unavailable'>('unknown');
  readonly error = ref<string | null>(null);
  readonly fetchedAt = ref<number | null>(null);
  readonly builtins = shallowRef<readonly BuiltinModuleDescriptor[]>(BUILTINS);
  readonly extensions = shallowRef<readonly ExtensionModuleDescriptor[]>([]);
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
  }

  async refresh(): Promise<void> {
    if (this.fetchImpl === null) {
      this.catalogState.value = 'error';
      this.error.value = 'fetch is unavailable in this runtime';
      return;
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
      if (generation !== this.generation) return;
      this.rootState.value =
        state === 'ready' || state === 'missing' || state === 'unreadable' || state === 'unavailable'
          ? state
          : 'unknown';
      this.extensions.value = rawModules
        .filter(isRecord)
        .map((entry) => toDescriptor(entry as HostCatalogModule, this.profile))
        .filter((entry) => entry.id.length > 0 && entry.version.length > 0);
      this.catalogState.value = 'ready';
      this.error.value = null;
      this.fetchedAt.value = Date.now();
    } catch (error) {
      if (generation !== this.generation) return;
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
    }));
    const extensions: DirectoryApp[] = this.extensions.value.map((module) => ({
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
    }));
    return [...builtins, ...extensions];
  }

  findExtension(id: string, version: string): ExtensionModuleDescriptor | undefined {
    return this.extensions.value.find(
      (module) => module.id === id && module.version === version,
    );
  }

  findExtensionById(id: string): ExtensionModuleDescriptor | undefined {
    const matches = this.extensions.value.filter((module) => module.id === id);
    return matches.find((module) => module.loadable) ?? matches[0];
  }

  findBuiltin(moduleType: ModuleType): BuiltinModuleDescriptor | undefined {
    return this.builtins.value.find((module) => module.moduleType === moduleType);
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
        manifest: module.manifest,
      };
      return toDescriptor(raw, this.profile);
    });
    this.extensions.value = current;
  }

  private persist(): void {
    if (typeof localStorage === 'undefined') return;
    try {
      localStorage.setItem(PROFILE_KEY, JSON.stringify(this.profile));
    } catch {
      // Profile persistence is best-effort; the in-memory state still applies.
    }
  }
}
