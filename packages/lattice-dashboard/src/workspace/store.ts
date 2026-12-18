import type { SerializedDockview } from 'dockview-core';
import {
  WORKSPACE_CORRUPT_KEY,
  WORKSPACE_STORAGE_KEY,
  decodeWorkspace,
  encodeWorkspace,
  type WorkspaceLoadResult,
} from './schema';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function defaultStorage(): StorageLike | null {
  try {
    if (typeof window === 'undefined' || window.localStorage === undefined) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export interface WorkspaceStoreOptions {
  legacyKeys?: readonly string[];
  onPersist?: (payload: Record<string, unknown> | null, options?: { keepalive?: boolean }) => void;
}

/**
 * Versioned workspace persistence with debounced saves, immediate saves on
 * explicit structural edits, validation on load and a preserved corrupt copy
 * for diagnosis.
 */
export class WorkspaceStore {
  private readonly storage: StorageLike | null;
  private readonly now: () => string;
  /** Per-preset key; the default preserves the canonical Saigon workspace. */
  private readonly storageKey: string;
  private readonly corruptKey: string;
  private readonly legacyKeys: readonly string[];
  private readonly onPersist: WorkspaceStoreOptions['onPersist'];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pending: SerializedDockview | null = null;

  constructor(
    storage: StorageLike | null = defaultStorage(),
    now: () => string = () => new Date().toISOString(),
    storageKey: string = WORKSPACE_STORAGE_KEY,
    corruptKey: string = WORKSPACE_CORRUPT_KEY,
    options: WorkspaceStoreOptions = {},
  ) {
    this.storage = storage;
    this.now = now;
    this.storageKey = storageKey;
    this.corruptKey = corruptKey;
    this.legacyKeys = options.legacyKeys ?? [];
    this.onPersist = options.onPersist;
  }

  load(): WorkspaceLoadResult {
    if (this.storage === null) {
      return { layout: null, reason: 'missing', notice: null, corruptRaw: null };
    }
    let raw: string | null = null;
    try {
      raw = this.storage.getItem(this.storageKey);
    } catch {
      return { layout: null, reason: 'missing', notice: null, corruptRaw: null };
    }
    if (raw === null) {
      for (const legacyKey of this.legacyKeys) {
        try {
          const legacyRaw = this.storage.getItem(legacyKey);
          if (legacyRaw === null) continue;
          const legacy = decodeWorkspace(legacyRaw);
          if (legacy.reason === 'ok' && legacy.layout !== null) {
            // Migrate compatible legacy layout without discarding user work.
            this.save(legacy.layout, { notifyHost: false });
            return legacy;
          }
        } catch {
          // Ignore legacy key read errors.
        }
      }
    }
    const result = decodeWorkspace(raw);
    if (result.corruptRaw !== null) {
      try {
        this.storage.setItem(this.corruptKey, result.corruptRaw);
      } catch {
        // Quota or privacy mode: keep the in-memory notice, drop the archive.
      }
      try {
        this.storage.removeItem(this.storageKey);
      } catch {
        // Ignore storage failures; the shell still resets cleanly.
      }
    }
    return result;
  }

  save(
    layout: SerializedDockview,
    options: { notifyHost?: boolean; keepalive?: boolean } = {},
  ): boolean {
    const encoded = encodeWorkspace(layout, this.now());
    let wroteLocal = false;
    if (this.storage !== null) {
      try {
        this.storage.setItem(this.storageKey, encoded);
        wroteLocal = true;
      } catch {
        wroteLocal = false;
      }
    }
    if (options.notifyHost !== false && this.onPersist !== undefined) {
      try {
        const payload = JSON.parse(encoded) as Record<string, unknown>;
        this.onPersist(payload, { keepalive: options.keepalive });
      } catch {
        // Host sync is best-effort.
      }
    }
    return wroteLocal;
  }

  /**
   * Cancels any queued debounced write and persists immediately. Use after
   * explicit module additions, removals, or layout restores so a fast reload or
   * window close never drops the update.
   */
  saveImmediate(layout: SerializedDockview, options: { keepalive?: boolean } = {}): boolean {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending = null;
    return this.save(layout, options);
  }

  scheduleSave(layout: SerializedDockview, delayMs = 400): void {
    this.pending = layout;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      const pending = this.pending;
      this.pending = null;
      if (pending !== null) this.save(pending);
    }, delayMs);
  }

  /** Flushes a pending debounced layout immediately (call on teardown). */
  flush(options: { keepalive?: boolean } = {}): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const pending = this.pending;
    this.pending = null;
    if (pending !== null) this.save(pending, options);
  }

  clear(options: { notifyHost?: boolean } = {}): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending = null;
    if (this.storage !== null) {
      try {
        this.storage.removeItem(this.storageKey);
      } catch {
        // Ignore.
      }
    }
    if (options.notifyHost !== false && this.onPersist !== undefined) {
      this.onPersist(null);
    }
  }

  readCorrupt(): string | null {
    if (this.storage === null) return null;
    try {
      return this.storage.getItem(this.corruptKey);
    } catch {
      return null;
    }
  }
}
