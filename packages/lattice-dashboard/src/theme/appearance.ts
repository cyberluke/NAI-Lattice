/**
 * Live appearance controller.
 *
 * Appearance is intentionally independent from the workspace layout: resetting
 * colours never touches panel identities/config and restoring a layout never
 * overwrites the user's theme. Both are versioned localStorage documents.
 */
import { computed, shallowRef, type ComputedRef, type ShallowRef } from 'vue';
import { pushHostWorkspaceState } from '../workspace/host-state';
import {
  APPEARANCE_PRESETS,
  DENSITY_PRESETS,
  MODULE_FAMILIES,
  SAIGON_COLOR_ORDER,
  SEMANTIC_COLOR_ORDER,
  appearanceCssVariables,
  appearanceExport,
  defaultAppearance,
  dockviewTheme,
  hexToRgba,
  isHexColour,
  normalizeAppearance,
  presetById,
  type AppearanceSettings,
  type Density,
  type ModuleFamily,
  type SaigonColorKey,
  type SemanticColours,
  type AppearanceDnd,
  type AppearanceFloating,
  type AppearanceGeometry,
  type AppearanceTabs,
} from './saigon';

export const APPEARANCE_STORAGE_KEY = 'nai.lattice.appearance.v1';
export const APPEARANCE_CORRUPT_KEY = `${APPEARANCE_STORAGE_KEY}.corrupt`;
export const APPEARANCE_SCHEMA_VERSION = 1;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface AppearanceLoadResult {
  settings: AppearanceSettings;
  reason: 'missing' | 'ok' | 'migrated' | 'malformed' | 'invalid' | 'version-mismatch';
  notice: string | null;
  corruptRaw: string | null;
}

export interface NamedAppearancePreset {
  id: string;
  name: string;
  savedAt: string;
  settings: AppearanceSettings;
}

export interface AppearanceDocument {
  version: 1;
  active: AppearanceSettings;
  presets: NamedAppearancePreset[];
}

export function defaultStorage(): StorageLike | null {
  try {
    if (typeof window === 'undefined' || window.localStorage === undefined) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function decodeAppearanceDocument(raw: string | null): {
  document: AppearanceDocument;
  reason: AppearanceLoadResult['reason'];
  notice: string | null;
  corruptRaw: string | null;
} {
  const empty: AppearanceDocument = { version: 1, active: defaultAppearance(), presets: [] };
  if (raw === null) return { document: empty, reason: 'missing', notice: null, corruptRaw: null };
  if (raw.length > 1_000_000) {
    return {
      document: empty,
      reason: 'invalid',
      notice: 'Saved appearance was too large and was replaced by the canonical Saigon theme.',
      corruptRaw: raw,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return {
      document: empty,
      reason: 'malformed',
      notice: 'Saved appearance was malformed and was replaced by the canonical Saigon theme.',
      corruptRaw: raw,
    };
  }
  const record = readRecord(parsed);
  if (record === null) {
    return {
      document: empty,
      reason: 'invalid',
      notice: 'Saved appearance had an invalid shape and was replaced by the canonical Saigon theme.',
      corruptRaw: raw,
    };
  }
  const version = record['version'];
  const active = normalizeAppearance(record['active'] ?? record['settings'] ?? record);
  const presets: NamedAppearancePreset[] = [];
  if (Array.isArray(record['presets'])) {
    for (const entry of record['presets'].slice(0, 40)) {
      const preset = readRecord(entry);
      if (preset === null) continue;
      const id = typeof preset['id'] === 'string' ? preset['id'].slice(0, 80) : '';
      const name = typeof preset['name'] === 'string' ? preset['name'].slice(0, 120) : '';
      if (id.length === 0 || name.length === 0) continue;
      presets.push({
        id,
        name,
        savedAt: typeof preset['savedAt'] === 'string' ? preset['savedAt'] : new Date(0).toISOString(),
        settings: normalizeAppearance(preset['settings']),
      });
    }
  }
  if (version !== APPEARANCE_SCHEMA_VERSION) {
    return {
      document: { version: 1, active, presets },
      reason: 'version-mismatch',
      notice:
        'Saved appearance schema changed; the compatible values were migrated and the canonical Saigon defaults filled the rest.',
      corruptRaw: null,
    };
  }
  return {
    document: { version: 1, active, presets },
    reason: 'ok',
    notice: null,
    corruptRaw: null,
  };
}

export function encodeAppearanceDocument(document: AppearanceDocument): string {
  return JSON.stringify(document);
}

/**
 * Parses imported theme JSON. Both the dashboard envelope and a bare
 * AppearanceSettings object are accepted; invalid content is rejected with a
 * message instead of partially applying.
 */
export function decodeImportedAppearance(raw: string): { settings: AppearanceSettings; error: string | null } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return { settings: defaultAppearance(), error: 'Theme JSON is not valid JSON.' };
  }
  const record = readRecord(parsed);
  if (record === null) {
    return { settings: defaultAppearance(), error: 'Theme JSON must be an object.' };
  }
  if (record['kind'] !== undefined && record['kind'] !== 'nai.lattice.appearance') {
    return { settings: defaultAppearance(), error: 'This file is not a NAI Lattice appearance export.' };
  }
  const candidate = record['settings'] ?? record['active'] ?? record;
  const settings = normalizeAppearance(candidate);
  if (settings.semantic.accent === defaultAppearance().semantic.accent && !hasAnyColour(candidate)) {
    return { settings, error: 'Theme JSON did not contain any recognised colour tokens.' };
  }
  return { settings, error: null };
}

function hasAnyColour(value: unknown): boolean {
  const record = readRecord(value);
  if (record === null) return false;
  const palette = readRecord(record['palette']);
  if (palette !== null && SAIGON_COLOR_ORDER.some((key) => isHexColour(palette[key]))) return true;
  const semantic = readRecord(record['semantic']);
  if (semantic !== null && SEMANTIC_COLOR_ORDER.some((key) => isHexColour(semantic[key]))) return true;
  return false;
}

export class AppearanceController {
  private readonly storage: StorageLike | null;
  private readonly now: () => string;
  readonly state: ShallowRef<AppearanceDocument>;
  readonly settings: ComputedRef<AppearanceSettings>;
  private readonly media: MediaQueryList | null;
  private mediaListener: (() => void) | null = null;
  private lastNotice: string | null = null;

  constructor(storage: StorageLike | null = defaultStorage(), now: () => string = () => new Date().toISOString()) {
    this.storage = storage;
    this.now = now;
    const loaded = this.load();
    this.state = shallowRef(loaded.document);
    this.settings = computed(() => this.state.value.active);
    this.lastNotice = loaded.notice;
    this.media =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;
    if (this.media !== null) {
      this.mediaListener = () => this.apply();
      if (typeof this.media.addEventListener === 'function') {
        this.media.addEventListener('change', this.mediaListener);
      }
    }
    this.apply();
  }

  get loadNotice(): string | null {
    return this.lastNotice;
  }

  clearNotice(): void {
    this.lastNotice = null;
  }

  load(): ReturnType<typeof decodeAppearanceDocument> {
    if (this.storage === null) {
      return { document: { version: 1, active: defaultAppearance(), presets: [] }, reason: 'missing', notice: null, corruptRaw: null };
    }
    let raw: string | null = null;
    try {
      raw = this.storage.getItem(APPEARANCE_STORAGE_KEY);
    } catch {
      return { document: { version: 1, active: defaultAppearance(), presets: [] }, reason: 'missing', notice: null, corruptRaw: null };
    }
    const decoded = decodeAppearanceDocument(raw);
    if (decoded.corruptRaw !== null) {
      try {
        this.storage.setItem(APPEARANCE_CORRUPT_KEY, decoded.corruptRaw);
      } catch {
        // Quota/privacy mode: keep the in-memory notice only.
      }
      try {
        this.storage.removeItem(APPEARANCE_STORAGE_KEY);
      } catch {
        // Ignore.
      }
    }
    return decoded;
  }

  private persist(notifyHost = true): void {
    if (this.storage !== null) {
      try {
        this.storage.setItem(APPEARANCE_STORAGE_KEY, encodeAppearanceDocument(this.state.value));
      } catch {
        // Appearance must keep working in memory when storage is unavailable.
      }
    }
    if (notifyHost && this.storage === defaultStorage()) {
      void pushHostWorkspaceState({ appearance: this.state.value });
    }
  }

  hasLocalSaved(): boolean {
    if (this.storage === null) return false;
    try {
      return this.storage.getItem(APPEARANCE_STORAGE_KEY) !== null;
    } catch {
      return false;
    }
  }

  hydrateFromHost(raw: unknown): boolean {
    if (raw === null || raw === undefined || this.hasLocalSaved()) return false;
    const encoded = typeof raw === 'string' ? raw : JSON.stringify(raw);
    const decoded = decodeAppearanceDocument(encoded);
    if (decoded.reason !== 'ok') return false;
    this.state.value = decoded.document;
    this.persist(false);
    this.apply();
    return true;
  }

  private commit(next: AppearanceSettings): void {
    this.state.value = { ...this.state.value, active: next };
    this.persist();
    this.apply();
  }

  apply(): void {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    const settings = this.settings.value;
    const vars = appearanceCssVariables(settings);
    const previous = root.dataset['naiAppliedVars'];
    if (previous !== undefined) {
      for (const name of previous.split(' ')) {
        if (name.length > 0 && !(name in vars)) root.style.removeProperty(name);
      }
    }
    for (const [name, value] of Object.entries(vars)) root.style.setProperty(name, value);
    root.dataset['naiAppliedVars'] = Object.keys(vars).join(' ');
    root.dataset['naiTheme'] = 'saigon';
    root.dataset['naiDensity'] = settings.geometry.density;
    root.dataset['naiActiveTab'] = settings.tabs.activeStyle;
    root.dataset['naiCloseButtons'] = settings.tabs.closeButtons ? 'true' : 'false';
    root.dataset['naiTabDividers'] = settings.tabs.tabDividers ? 'true' : 'false';
    root.dataset['naiMotion'] = this.motionReduced() ? 'reduced' : 'full';
    root.dataset['naiTabIndicator'] = settings.dnd.tabIndicator;
    root.dataset['naiFloatTitlebar'] = settings.floating.titlebarTone;
    root.style.setProperty(
      '--dv-floating-border-width',
      `${settings.floating.borderWidthPx}px`,
    );
    root.style.setProperty(
      '--nai-floating-opacity',
      (0.35 + 0.4 * settings.floating.shadowIntensity).toFixed(2),
    );
  }

  motionReduced(): boolean {
    return (this.media?.matches ?? false) || this.settings.value.dnd.reducedMotion;
  }

  setActive(settings: AppearanceSettings, preset: string | null = null): void {
    const normalized = normalizeAppearance(settings);
    normalized.preset = preset;
    this.commit(normalized);
  }

  setPaletteColor(key: SaigonColorKey, value: string): void {
    if (!isHexColour(value)) return;
    const settings = this.settings.value;
    const previous = settings.palette[key].toUpperCase();
    const next = value.toUpperCase();
    const semantic = { ...settings.semantic };
    // Primitive -> semantic propagation: only tokens still pointing at the old
    // primitive follow it. An explicit semantic override is never clobbered.
    for (const semanticKey of SEMANTIC_COLOR_ORDER) {
      if (semantic[semanticKey].toUpperCase() === previous) semantic[semanticKey] = next;
    }
    const moduleFamilies = { ...settings.moduleFamilies };
    for (const family of MODULE_FAMILIES) {
      if (moduleFamilies[family].accent.toUpperCase() === previous) {
        moduleFamilies[family] = { accent: next, surface: hexToRgba(next, 0.12) };
      }
    }
    const chartSeries = settings.chartSeries.map((colour) =>
      colour.toUpperCase() === previous ? next : colour,
    );
    this.commit({
      ...settings,
      palette: { ...settings.palette, [key]: next },
      semantic,
      moduleFamilies,
      chartSeries,
    });
  }

  setSemanticColor(key: keyof SemanticColours, value: string): void {
    if (!isHexColour(value)) return;
    this.commit({ ...this.settings.value, semantic: { ...this.settings.value.semantic, [key]: value.toUpperCase() } });
  }

  setModuleFamily(family: ModuleFamily, patch: Partial<AppearanceSettings['moduleFamilies'][ModuleFamily]>): void {
    const current = this.settings.value.moduleFamilies[family];
    if (patch.accent !== undefined && !isHexColour(patch.accent)) return;
    const next = {
      accent: patch.accent ?? current.accent,
      // An accent edit re-derives the tint unless the caller supplies one, so
      // catalog chips, tab washes and selected surfaces stay coherent.
      surface:
        patch.surface ?? (patch.accent !== undefined ? hexToRgba(patch.accent, 0.12) : current.surface),
    };
    this.commit({
      ...this.settings.value,
      moduleFamilies: { ...this.settings.value.moduleFamilies, [family]: next },
    });
  }

  setGeometry(patch: Partial<AppearanceGeometry>): void {
    this.commit({ ...this.settings.value, geometry: { ...this.settings.value.geometry, ...patch } });
  }

  setDensity(density: Density): void {
    const preset = DENSITY_PRESETS[density];
    this.commit({
      ...this.settings.value,
      geometry: { ...this.settings.value.geometry, ...preset, density },
    });
  }

  setTabs(patch: Partial<AppearanceTabs>): void {
    this.commit({ ...this.settings.value, tabs: { ...this.settings.value.tabs, ...patch } });
  }

  setDnd(patch: Partial<AppearanceDnd>): void {
    this.commit({ ...this.settings.value, dnd: { ...this.settings.value.dnd, ...patch } });
  }

  setFloating(patch: Partial<AppearanceFloating>): void {
    this.commit({ ...this.settings.value, floating: { ...this.settings.value.floating, ...patch } });
  }

  setChartSeries(series: string[]): void {
    const colours = series.filter(isHexColour).slice(0, 16).map((colour) => colour.toUpperCase());
    if (colours.length < 3) return;
    this.commit({ ...this.settings.value, chartSeries: colours });
  }

  setChartColour(index: number, value: string): void {
    if (!isHexColour(value)) return;
    const series = [...this.settings.value.chartSeries];
    if (index < 0 || index >= series.length) return;
    series[index] = value.toUpperCase();
    this.commit({ ...this.settings.value, chartSeries: series });
  }

  applyPreset(id: string): void {
    const preset = presetById(id);
    if (preset === undefined) return;
    this.setActive(preset.build(), preset.id);
  }

  reset(): void {
    this.setActive(defaultAppearance(), 'saigon');
  }

  /** Named appearance presets, independent from the workspace layout library. */
  saveNamedPreset(name: string): NamedAppearancePreset {
    const trimmed = name.trim().slice(0, 120) || `Preset ${this.state.value.presets.length + 1}`;
    const preset: NamedAppearancePreset = {
      id: `appearance-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      name: trimmed,
      savedAt: this.now(),
      settings: normalizeAppearance(this.settings.value),
    };
    this.state.value = { ...this.state.value, presets: [preset, ...this.state.value.presets].slice(0, 40) };
    this.persist();
    return preset;
  }

  applyNamedPreset(id: string): void {
    const preset = this.state.value.presets.find((entry) => entry.id === id);
    if (preset === undefined) return;
    this.setActive(normalizeAppearance(preset.settings), preset.settings.preset);
  }

  deleteNamedPreset(id: string): void {
    this.state.value = {
      ...this.state.value,
      presets: this.state.value.presets.filter((entry) => entry.id !== id),
    };
    this.persist();
  }

  exportJson(): string {
    return appearanceExport(this.settings.value);
  }

  importJson(raw: string): string | null {
    const decoded = decodeImportedAppearance(raw);
    if (decoded.error !== null) return decoded.error;
    this.setActive(decoded.settings, decoded.settings.preset);
    return null;
  }

  /** Applies the Dockview adapter to the live dock instance. */
  dockTheme(reducedMotion = this.motionReduced()): ReturnType<typeof dockviewTheme> {
    return dockviewTheme(this.settings.value, reducedMotion);
  }

  dispose(): void {
    if (this.media !== null && this.mediaListener !== null && typeof this.media.removeEventListener === 'function') {
      this.media.removeEventListener('change', this.mediaListener);
    }
    this.mediaListener = null;
  }
}

/**
 * Module-level singleton: the dashboard has exactly one live document and one
 * appearance, and both the shell and the sandboxed extension bridge must read
 * the same token state.
 */
export const appearanceController = new AppearanceController();

export function installAppearance(): void {
  appearanceController.apply();
}

/** Built-in presets and module families are re-exported for the studio UI. */
export { APPEARANCE_PRESETS, MODULE_FAMILIES };
