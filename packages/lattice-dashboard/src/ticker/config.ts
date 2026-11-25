/**
 * Ticker configuration contract.
 *
 * This module is deliberately framework-independent: the engine, the settings
 * UI and tests all normalize through the same rules. Configuration is persisted
 * per user (`localStorage`) and is inherited by every `NaiTickerText`.
 */

export const TICKER_CONFIG_VERSION = 1 as const;
export const TICKER_STORAGE_KEY = 'nai.lattice.ticker.v1';

/**
 * Eligible field categories (P0 addendum §4). Adding a category later is
 * additive: an unknown category is enabled by default when an older payload is
 * loaded, so new fields inherit the user's global ticker setting.
 */
export const TICKER_CATEGORIES = [
  { id: 'path', label: 'Filesystem paths', group: 'Paths & storage' },
  { id: 'storage', label: 'Storage locations', group: 'Paths & storage' },
  { id: 'runtime', label: 'Runtime directories', group: 'Paths & storage' },
  { id: 'component', label: 'Component namespaces', group: 'Execution' },
  { id: 'process', label: 'Process names', group: 'Execution' },
  { id: 'model', label: 'Model identifiers', group: 'Execution' },
  { id: 'trace', label: 'Trace IDs', group: 'Execution' },
  { id: 'span', label: 'Span IDs', group: 'Execution' },
  { id: 'operation', label: 'Operation names', group: 'Execution' },
  { id: 'dependency', label: 'Dependency names', group: 'Execution' },
  { id: 'feature', label: 'Feature lists', group: 'Status & errors' },
  { id: 'status', label: 'Long status details', group: 'Status & errors' },
  { id: 'error', label: 'Error messages', group: 'Status & errors' },
  { id: 'table', label: 'Long table-cell values', group: 'Layout' },
  { id: 'hardware', label: 'Hardware device names', group: 'Layout' },
  { id: 'title', label: 'Module titles', group: 'Layout' },
  { id: 'generic', label: 'Other eligible text', group: 'Layout' },
] as const;

export type TickerCategoryId = (typeof TICKER_CATEGORIES)[number]['id'];

export type TickerMode = 'continuous' | 'interaction';
export type TickerReducedMotion = 'system' | 'on' | 'off';

export interface TickerConfig {
  readonly version: typeof TICKER_CONFIG_VERSION;
  readonly enabled: boolean;
  readonly velocityPxPerSecond: number;
  readonly initialPauseMs: number;
  readonly endPauseMs: number;
  /** Re-arm / re-measure cadence after a cycle or a value change. */
  readonly resetIntervalMs: number;
  readonly minOverflowPx: number;
  readonly mode: TickerMode;
  readonly reducedMotion: TickerReducedMotion;
  readonly categories: Readonly<Record<TickerCategoryId, boolean>>;
}

export interface TickerLimits {
  readonly min: number;
  readonly max: number;
}

export const TICKER_LIMITS: Readonly<
  Record<
    'velocityPxPerSecond' | 'initialPauseMs' | 'endPauseMs' | 'resetIntervalMs' | 'minOverflowPx',
    TickerLimits
  >
> = {
  // Long text at a constant spatial velocity: faster than 120 px/s becomes
  // unreadable; below 4 px/s is indistinguishable from frozen.
  velocityPxPerSecond: { min: 4, max: 120 },
  initialPauseMs: { min: 0, max: 20_000 },
  endPauseMs: { min: 0, max: 20_000 },
  resetIntervalMs: { min: 50, max: 10_000 },
  minOverflowPx: { min: 0, max: 200 },
};

export const TICKER_DEFAULTS: TickerConfig = {
  version: TICKER_CONFIG_VERSION,
  enabled: true,
  velocityPxPerSecond: 24,
  initialPauseMs: 2_000,
  endPauseMs: 2_000,
  resetIntervalMs: 500,
  minOverflowPx: 8,
  mode: 'continuous',
  reducedMotion: 'system',
  categories: Object.freeze(
    Object.fromEntries(TICKER_CATEGORIES.map((category) => [category.id, true])),
  ) as Readonly<Record<TickerCategoryId, boolean>>,
};

export interface TickerStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function defaultTickerStorage(): TickerStorageLike | null {
  try {
    if (typeof window === 'undefined' || window.localStorage === undefined) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function clampNumber(value: unknown, limits: TickerLimits, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(limits.max, Math.max(limits.min, Math.round(value)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function categoriesFrom(raw: unknown): Record<TickerCategoryId, boolean> {
  const source = isRecord(raw) ? raw : {};
  const result = {} as Record<TickerCategoryId, boolean>;
  for (const category of TICKER_CATEGORIES) {
    const value = source[category.id];
    result[category.id] = typeof value === 'boolean' ? value : true;
  }
  return result;
}

/**
 * Normalizes any persisted/partial payload into a complete config. Unknown
 * fields are dropped; missing fields and missing categories inherit defaults.
 */
export function normalizeTickerConfig(raw: unknown): TickerConfig {
  const source = isRecord(raw) ? raw : {};
  const mode: TickerMode = source.mode === 'interaction' ? 'interaction' : 'continuous';
  const reducedMotion: TickerReducedMotion =
    source.reducedMotion === 'on' || source.reducedMotion === 'off'
      ? source.reducedMotion
      : 'system';
  return {
    version: TICKER_CONFIG_VERSION,
    enabled: typeof source.enabled === 'boolean' ? source.enabled : TICKER_DEFAULTS.enabled,
    velocityPxPerSecond: clampNumber(
      source.velocityPxPerSecond,
      TICKER_LIMITS.velocityPxPerSecond,
      TICKER_DEFAULTS.velocityPxPerSecond,
    ),
    initialPauseMs: clampNumber(
      source.initialPauseMs,
      TICKER_LIMITS.initialPauseMs,
      TICKER_DEFAULTS.initialPauseMs,
    ),
    endPauseMs: clampNumber(
      source.endPauseMs,
      TICKER_LIMITS.endPauseMs,
      TICKER_DEFAULTS.endPauseMs,
    ),
    resetIntervalMs: clampNumber(
      source.resetIntervalMs,
      TICKER_LIMITS.resetIntervalMs,
      TICKER_DEFAULTS.resetIntervalMs,
    ),
    minOverflowPx: clampNumber(
      source.minOverflowPx,
      TICKER_LIMITS.minOverflowPx,
      TICKER_DEFAULTS.minOverflowPx,
    ),
    mode,
    reducedMotion,
    categories: Object.freeze(categoriesFrom(source.categories)),
  };
}

export function loadTickerConfig(
  storage: TickerStorageLike | null = defaultTickerStorage(),
): TickerConfig {
  if (storage === null) return normalizeTickerConfig(null);
  try {
    const raw = storage.getItem(TICKER_STORAGE_KEY);
    if (raw === null || raw.trim().length === 0) return normalizeTickerConfig(null);
    return normalizeTickerConfig(JSON.parse(raw));
  } catch {
    // Corrupt or inaccessible storage is a normal state: defaults, never a
    // crash and never a partially applied config.
    return normalizeTickerConfig(null);
  }
}

export function saveTickerConfig(
  config: TickerConfig,
  storage: TickerStorageLike | null = defaultTickerStorage(),
): boolean {
  if (storage === null) return false;
  try {
    storage.setItem(TICKER_STORAGE_KEY, JSON.stringify(config));
    return true;
  } catch {
    return false;
  }
}

export function systemPrefersReducedMotion(): boolean {
  try {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

/** `on` wins, `off` wins, otherwise the operating-system preference applies. */
export function reducedMotionActive(config: TickerConfig, systemReduced: boolean): boolean {
  if (config.reducedMotion === 'on') return true;
  if (config.reducedMotion === 'off') return false;
  return systemReduced;
}

export function categoryLabel(id: TickerCategoryId): string {
  return TICKER_CATEGORIES.find((category) => category.id === id)?.label ?? id;
}
