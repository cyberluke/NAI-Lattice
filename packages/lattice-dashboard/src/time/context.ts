import { computed, ref, type ComputedRef, type Ref } from 'vue';
import type { InvestigationWindow } from '../extensions/protocol';

/**
 * Canonical investigation time selection.
 *
 * The interop hub owns the cross-module window (and broadcasts it as
 * `nai.lattice.time-range`); this store is the Vue-reactive projection the
 * shell and built-in modules bind to. It never invents a second window.
 */

export type TimePreset =
  | 'live'
  | '15m'
  | '30m'
  | '1h'
  | '4h'
  | '12h'
  | '24h'
  | '7d'
  | 'custom';

export interface TimePresetDefinition {
  id: TimePreset;
  label: string;
  durationMs: number | null;
}

/** Visible, stable preset order for the global time toolbar. */
export const TIME_PRESETS: readonly TimePresetDefinition[] = [
  { id: '15m', label: '15m', durationMs: 15 * 60 * 1000 },
  { id: '30m', label: '30m', durationMs: 30 * 60 * 1000 },
  { id: '1h', label: '1h', durationMs: 60 * 60 * 1000 },
  { id: '4h', label: '4h', durationMs: 4 * 60 * 60 * 1000 },
  { id: '12h', label: '12h', durationMs: 12 * 60 * 60 * 1000 },
  { id: '24h', label: '24h', durationMs: 24 * 60 * 60 * 1000 },
  { id: '7d', label: '7d', durationMs: 7 * 24 * 60 * 60 * 1000 },
  { id: 'custom', label: 'CUSTOM', durationMs: null },
  { id: 'live', label: 'LIVE', durationMs: null },
];

const STORAGE_KEY = 'nai.lattice.time-context.v1';
const PRESET_IDS = new Set<TimePreset>(TIME_PRESETS.map((preset) => preset.id));

export interface TimeWindowBridge {
  getWindow(): InvestigationWindow;
  setWindow(input: Partial<InvestigationWindow>): InvestigationWindow;
  onWindow(handler: (window: InvestigationWindow) => void): () => void;
}

export interface TimeContextOptions {
  hub?: TimeWindowBridge | null;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  now?: () => number;
}

export interface TimeContextStore {
  preset: Ref<TimePreset>;
  sinceMs: Ref<number | null>;
  untilMs: Ref<number | null>;
  isLive: ComputedRef<boolean>;
  hasRange: ComputedRef<boolean>;
  label: ComputedRef<string>;
  selectPreset(id: TimePreset, at?: number): boolean;
  setRange(sinceMs: number, untilMs: number): boolean;
  clear(): void;
}

interface StoredSelection {
  preset: TimePreset;
  sinceMs: number | null;
  untilMs: number | null;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** Local wall-clock label for an absolute UTC-ms instant. */
export function formatLocalDateTime(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** `datetime-local` input value in the operator's local timezone. */
export function toLocalDateTimeInput(ms: number): string {
  return formatLocalDateTime(ms).replace(' ', 'T');
}

/** Parses a `datetime-local` value as local time; null when invalid. */
export function fromLocalDateTimeInput(value: string): number | null {
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? Math.trunc(ms) : null;
}

function isPreset(value: unknown): value is TimePreset {
  return typeof value === 'string' && PRESET_IDS.has(value as TimePreset);
}

function durationFor(id: TimePreset): number | null {
  const definition = TIME_PRESETS.find((preset) => preset.id === id);
  return definition?.durationMs ?? null;
}

function presetForWindow(window: InvestigationWindow): TimePreset {
  if (window.mode === 'live') return 'live';
  return isPreset(window.preset) ? window.preset : 'custom';
}

function validRange(sinceMs: number | null, untilMs: number | null): boolean {
  return (
    sinceMs !== null &&
    untilMs !== null &&
    Number.isFinite(sinceMs) &&
    Number.isFinite(untilMs) &&
    sinceMs > 0 &&
    untilMs > sinceMs
  );
}

function defaultStorage(): Pick<Storage, 'getItem' | 'setItem'> | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

function readStored(
  storage: Pick<Storage, 'getItem' | 'setItem'> | null,
): StoredSelection | null {
  if (storage === null) return null;
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (!isPreset(record['preset'])) return null;
    const since = typeof record['sinceMs'] === 'number' ? Math.trunc(record['sinceMs']) : null;
    const until = typeof record['untilMs'] === 'number' ? Math.trunc(record['untilMs']) : null;
    return { preset: record['preset'], sinceMs: since, untilMs: until };
  } catch {
    return null;
  }
}

function writeStored(
  storage: Pick<Storage, 'getItem' | 'setItem'> | null,
  selection: StoredSelection,
): void {
  if (storage === null) return;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(selection));
  } catch {
    // Persistence is a convenience; the selected window stays in memory.
  }
}

export function createTimeContextStore(options: TimeContextOptions = {}): TimeContextStore {
  const hub = options.hub ?? null;
  const storage = options.storage === undefined ? defaultStorage() : options.storage;
  const now = options.now ?? (() => Date.now());

  const preset = ref<TimePreset>('live');
  const sinceMs = ref<number | null>(null);
  const untilMs = ref<number | null>(null);

  function persist(): void {
    writeStored(storage, {
      preset: preset.value,
      sinceMs: sinceMs.value,
      untilMs: untilMs.value,
    });
  }

  function applyWindow(window: InvestigationWindow): void {
    if (window.mode === 'live') {
      preset.value = 'live';
      sinceMs.value = null;
      untilMs.value = null;
    } else {
      preset.value = presetForWindow(window);
      sinceMs.value =
        typeof window.sinceMs === 'number' && Number.isFinite(window.sinceMs)
          ? Math.trunc(window.sinceMs)
          : null;
      untilMs.value =
        typeof window.untilMs === 'number' && Number.isFinite(window.untilMs)
          ? Math.trunc(window.untilMs)
          : null;
    }
    persist();
  }

  if (hub !== null) hub.onWindow(applyWindow);

  function setWindow(input: Partial<InvestigationWindow>): boolean {
    if (hub !== null) {
      try {
        hub.setWindow(input);
        return true;
      } catch {
        return false;
      }
    }
    const mode = input.mode ?? (preset.value === 'live' ? 'live' : 'fixed');
    if (mode === 'live') {
      applyWindow({ mode: 'live', sinceMs: null, untilMs: null, preset: input.preset ?? 'LIVE' });
      return true;
    }
    const nextSince = input.sinceMs ?? sinceMs.value;
    const nextUntil = input.untilMs ?? untilMs.value ?? now();
    if (!validRange(nextSince, nextUntil)) return false;
    applyWindow({
      mode: 'fixed',
      sinceMs: Math.trunc(nextSince as number),
      untilMs: Math.trunc(nextUntil as number),
      preset: input.preset ?? null,
    });
    return true;
  }

  function selectPreset(id: TimePreset, at: number = now()): boolean {
    if (id === 'custom') return false;
    if (id === 'live') return setWindow({ mode: 'live', preset: 'LIVE' });
    const duration = durationFor(id);
    if (duration === null) return false;
    const end = Math.trunc(at);
    return setWindow({ mode: 'fixed', sinceMs: end - duration, untilMs: end, preset: id });
  }

  function setRange(rangeSince: number, rangeUntil: number): boolean {
    const start = Math.trunc(rangeSince);
    const end = Math.trunc(rangeUntil);
    if (!validRange(start, end)) return false;
    return setWindow({ mode: 'fixed', sinceMs: start, untilMs: end, preset: 'custom' });
  }

  function clear(): void {
    void selectPreset('live');
  }

  const stored = readStored(storage);
  if (stored !== null) {
    if (stored.preset === 'live') {
      setWindow({ mode: 'live', preset: 'LIVE' });
    } else if (stored.preset === 'custom') {
      if (validRange(stored.sinceMs, stored.untilMs)) {
        setWindow({
          mode: 'fixed',
          sinceMs: stored.sinceMs as number,
          untilMs: stored.untilMs as number,
          preset: 'custom',
        });
      } else {
        setWindow({ mode: 'live', preset: 'LIVE' });
      }
    } else {
      const duration = durationFor(stored.preset);
      if (duration !== null) {
        const end = now();
        setWindow({ mode: 'fixed', sinceMs: end - duration, untilMs: end, preset: stored.preset });
      } else {
        setWindow({ mode: 'live', preset: 'LIVE' });
      }
    }
  } else if (hub !== null) {
    // Reflect any window already configured by an extension or host before the
    // shell mounted, without inventing one.
    applyWindow(hub.getWindow());
  }

  const label = computed(() => {
    if (preset.value === 'live') return 'LIVE';
    if (preset.value === 'custom') {
      if (sinceMs.value === null || untilMs.value === null) return 'CUSTOM';
      return `${formatLocalDateTime(sinceMs.value)} → ${formatLocalDateTime(untilMs.value)}`;
    }
    const definition = TIME_PRESETS.find((entry) => entry.id === preset.value);
    return definition === undefined ? 'CUSTOM' : `LAST ${definition.label.toUpperCase()}`;
  });

  return {
    preset,
    sinceMs,
    untilMs,
    isLive: computed(() => preset.value === 'live'),
    hasRange: computed(() => sinceMs.value !== null && untilMs.value !== null),
    label,
    selectPreset,
    setRange,
    clear,
  };
}
