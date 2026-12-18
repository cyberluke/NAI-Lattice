/**
 * Optional workspace presets.
 *
 * Saigon is the canonical observability workspace and the startup default
 * (preset key v2). Markets is a separate, opt-in layout with its own storage
 * key so switching never overwrites the other layout. Both layouts use the
 * same Dockview schema and validation; no second workspace implementation
 * exists.
 */

import { pushHostWorkspaceState } from './host-state';
import { WORKSPACE_CORRUPT_KEY, WORKSPACE_STORAGE_KEY } from './schema';
import { defaultStorage, type StorageLike } from './store';

/*
 * v2 resets the startup preset once. v1 was used during the Markets
 * exploration and could leave the terminal as the first view; Lattice
 * (Saigon) is the canonical default. An explicit preset switch is still
 * remembered under v2.
 */
export const WORKSPACE_PRESET_KEY = 'nai.lattice.workspace.preset.v2';
export const LEGACY_WORKSPACE_PRESET_KEY = 'nai.lattice.workspace.preset.v1';
/*
 * v3: Markets moved from a two-column chart/centre split to a terminal grid
 * (watchlist+company rail | chart+news stack | Signal column). v1/v2 remain
 * untouched so an older layout is recoverable, while v3 starts from the
 * canonical dense seed.
 */
export const MARKETS_WORKSPACE_STORAGE_KEY = 'nai.lattice.workspace.markets.v3';
export const MARKETS_WORKSPACE_CORRUPT_KEY = 'nai.lattice.workspace.markets.v3.corrupt';

export type WorkspacePreset = 'saigon' | 'markets';

const PRESETS: WorkspacePreset[] = ['saigon', 'markets'];

export function isWorkspacePreset(value: unknown): value is WorkspacePreset {
  return typeof value === 'string' && (PRESETS as string[]).includes(value);
}

export function workspaceStorageKey(preset: WorkspacePreset): string {
  return preset === 'markets' ? MARKETS_WORKSPACE_STORAGE_KEY : WORKSPACE_STORAGE_KEY;
}

export function workspaceCorruptKey(preset: WorkspacePreset): string {
  return preset === 'markets' ? MARKETS_WORKSPACE_CORRUPT_KEY : WORKSPACE_CORRUPT_KEY;
}

export function workspaceLegacyKeys(preset: WorkspacePreset): readonly string[] {
  return preset === 'markets'
    ? ['nai.lattice.workspace.markets.v2', 'nai.lattice.workspace.markets.v1']
    : ['nai.lattice.workspace.v1'];
}

export function loadWorkspacePreset(storage: StorageLike | null = defaultStorage()): WorkspacePreset {
  if (storage === null) return 'saigon';
  try {
    const raw = storage.getItem(WORKSPACE_PRESET_KEY);
    return isWorkspacePreset(raw) ? raw : 'saigon';
  } catch {
    return 'saigon';
  }
}

export function saveWorkspacePreset(
  preset: WorkspacePreset,
  storage: StorageLike | null = defaultStorage(),
  options: { notifyHost?: boolean } = {},
): void {
  if (storage !== null) {
    try {
      storage.setItem(WORKSPACE_PRESET_KEY, preset);
    } catch {
      // A preference write failure must not break the workspace.
    }
  }
  if (options.notifyHost !== false && storage === defaultStorage()) {
    void pushHostWorkspaceState({ preset });
  }
}
