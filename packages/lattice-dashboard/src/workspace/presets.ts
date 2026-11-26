/**
 * Optional workspace presets.
 *
 * Saigon is the canonical observability workspace and keeps the existing
 * versioned key. Markets is a separate, opt-in layout with its own storage key
 * so switching never overwrites the other layout. Both layouts use the same
 * Dockview schema and validation; no second workspace implementation exists.
 */

import { WORKSPACE_CORRUPT_KEY, WORKSPACE_STORAGE_KEY } from './schema';
import { defaultStorage, type StorageLike } from './store';

export const WORKSPACE_PRESET_KEY = 'nai.lattice.workspace.preset.v1';
export const MARKETS_WORKSPACE_STORAGE_KEY = 'nai.lattice.workspace.markets.v1';
export const MARKETS_WORKSPACE_CORRUPT_KEY = 'nai.lattice.workspace.markets.corrupt.v1';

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
): void {
  if (storage === null) return;
  try {
    storage.setItem(WORKSPACE_PRESET_KEY, preset);
  } catch {
    // A preference write failure must not break the workspace.
  }
}
