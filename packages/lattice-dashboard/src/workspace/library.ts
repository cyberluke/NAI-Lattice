/**
 * Named workspace layouts. This is deliberately separate from the appearance
 * document: a layout import can never overwrite colours and a theme import can
 * never move a panel. Every imported layout is validated against the current
 * workspace schema before Dockview sees it.
 */
import type { SerializedDockview } from 'dockview-core';
import { pushHostWorkspaceState } from './host-state';
import { WORKSPACE_VERSION, validateLayout } from './schema';

export const LAYOUT_LIBRARY_KEY = 'nai.lattice.layouts.v1';
export const LAYOUT_LIBRARY_CORRUPT_KEY = `${LAYOUT_LIBRARY_KEY}.corrupt`;
export const LAYOUT_LIBRARY_VERSION = 1;
export const MAX_NAMED_LAYOUTS = 30;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface NamedLayout {
  id: string;
  name: string;
  savedAt: string;
  layout: SerializedDockview;
}

export interface LayoutLibraryDocument {
  version: 1;
  layouts: NamedLayout[];
}

function emptyDocument(): LayoutLibraryDocument {
  return { version: 1, layouts: [] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readNamedLayout(value: unknown): NamedLayout | null {
  if (!isRecord(value)) return null;
  const id = typeof value['id'] === 'string' ? value['id'].slice(0, 80) : '';
  const name = typeof value['name'] === 'string' ? value['name'].trim().slice(0, 120) : '';
  const savedAt =
    typeof value['savedAt'] === 'string' ? value['savedAt'] : new Date(0).toISOString();
  if (id.length === 0 || name.length === 0) return null;
  const layout = value['layout'];
  if (validateLayout(layout) !== null) return null;
  return { id, name, savedAt, layout: layout as SerializedDockview };
}

export function decodeLayoutLibrary(raw: string | null): {
  document: LayoutLibraryDocument;
  reason: 'missing' | 'ok' | 'malformed' | 'invalid';
  notice: string | null;
  corruptRaw: string | null;
} {
  if (raw === null) {
    return { document: emptyDocument(), reason: 'missing', notice: null, corruptRaw: null };
  }
  if (raw.length > 8_000_000) {
    return {
      document: emptyDocument(),
      reason: 'invalid',
      notice: 'Saved layout library was too large and was not loaded.',
      corruptRaw: raw,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return {
      document: emptyDocument(),
      reason: 'malformed',
      notice: 'Saved layout library was malformed and was not loaded.',
      corruptRaw: raw,
    };
  }
  if (!isRecord(parsed)) {
    return {
      document: emptyDocument(),
      reason: 'invalid',
      notice: 'Saved layout library had an invalid shape and was not loaded.',
      corruptRaw: raw,
    };
  }
  if (parsed['version'] !== LAYOUT_LIBRARY_VERSION) {
    return {
      document: emptyDocument(),
      reason: 'invalid',
      notice: 'Saved layout library used an unsupported schema and was archived.',
      corruptRaw: raw,
    };
  }
  const layouts: NamedLayout[] = [];
  if (Array.isArray(parsed['layouts'])) {
    for (const entry of parsed['layouts'].slice(0, MAX_NAMED_LAYOUTS)) {
      const layout = readNamedLayout(entry);
      if (layout !== null) layouts.push(layout);
    }
  }
  return { document: { version: 1, layouts }, reason: 'ok', notice: null, corruptRaw: null };
}

export function encodeLayoutLibrary(document: LayoutLibraryDocument): string {
  return JSON.stringify(document);
}

export function defaultGlobalStorage(): StorageLike | null {
  try {
    if (typeof window === 'undefined' || window.localStorage === undefined) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export class LayoutLibrary {
  private readonly storage: StorageLike | null;
  private readonly now: () => string;
  private readonly loadNotice: string | null;
  private document: LayoutLibraryDocument;

  constructor(storage: StorageLike | null, now: () => string = () => new Date().toISOString()) {
    this.storage = storage;
    this.now = now;
    const decoded = this.load();
    this.document = decoded.document;
    this.loadNotice = decoded.notice;
  }

  private load(): ReturnType<typeof decodeLayoutLibrary> {
    if (this.storage === null) {
      return { document: emptyDocument(), reason: 'missing', notice: null, corruptRaw: null };
    }
    let raw: string | null = null;
    try {
      raw = this.storage.getItem(LAYOUT_LIBRARY_KEY);
    } catch {
      return { document: emptyDocument(), reason: 'missing', notice: null, corruptRaw: null };
    }
    const decoded = decodeLayoutLibrary(raw);
    if (decoded.corruptRaw !== null) {
      try {
        this.storage.setItem(LAYOUT_LIBRARY_CORRUPT_KEY, decoded.corruptRaw);
      } catch {
        // Quota/privacy mode: the visible notice is enough.
      }
      try {
        this.storage.removeItem(LAYOUT_LIBRARY_KEY);
      } catch {
        // Ignore.
      }
    }
    return decoded;
  }

  get notice(): string | null {
    return this.loadNotice;
  }

  list(): readonly NamedLayout[] {
    return this.document.layouts;
  }

  private persist(notifyHost = true): void {
    if (this.storage !== null) {
      try {
        this.storage.setItem(LAYOUT_LIBRARY_KEY, encodeLayoutLibrary(this.document));
      } catch {
        // Storage may be full; the named layout remains usable this session.
      }
    }
    if (notifyHost && this.storage === defaultGlobalStorage()) {
      void pushHostWorkspaceState({ library: this.document });
    }
  }

  hydrateFromHost(raw: unknown): boolean {
    if (raw === null || raw === undefined) return false;
    const encoded = typeof raw === 'string' ? raw : JSON.stringify(raw);
    const decoded = decodeLayoutLibrary(encoded);
    if (decoded.reason !== 'ok' || decoded.document.layouts.length === 0) return false;
    const existingIds = new Set(this.document.layouts.map((entry) => entry.id));
    const merged = [...this.document.layouts];
    let added = false;
    for (const entry of decoded.document.layouts) {
      if (!existingIds.has(entry.id)) {
        merged.push(entry);
        added = true;
      }
    }
    if (!added) return false;
    this.document = {
      version: 1,
      layouts: merged.slice(0, MAX_NAMED_LAYOUTS),
    };
    this.persist(false);
    return true;
  }

  exportDocument(): LayoutLibraryDocument {
    return this.document;
  }

  save(name: string, layout: SerializedDockview): NamedLayout | null {
    if (validateLayout(layout) !== null) return null;
    const trimmed = name.trim().slice(0, 120) || `Layout ${this.document.layouts.length + 1}`;
    const entry: NamedLayout = {
      id: `layout-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      name: trimmed,
      savedAt: this.now(),
      layout,
    };
    this.document = {
      version: 1,
      layouts: [entry, ...this.document.layouts].slice(0, MAX_NAMED_LAYOUTS),
    };
    this.persist();
    return entry;
  }

  rename(id: string, name: string): boolean {
    const trimmed = name.trim().slice(0, 120);
    if (trimmed.length === 0) return false;
    const layouts = this.document.layouts.map((entry) =>
      entry.id === id ? { ...entry, name: trimmed } : entry,
    );
    this.document = { version: 1, layouts };
    this.persist();
    return layouts.some((entry) => entry.id === id && entry.name === trimmed);
  }

  delete(id: string): void {
    this.document = {
      version: 1,
      layouts: this.document.layouts.filter((entry) => entry.id !== id),
    };
    this.persist();
  }

  get(id: string): NamedLayout | undefined {
    return this.document.layouts.find((entry) => entry.id === id);
  }

  exportOne(id: string): string | null {
    const entry = this.get(id);
    if (entry === undefined) return null;
    return JSON.stringify(
      {
        kind: 'nai.lattice.layout',
        version: 1,
        name: entry.name,
        exportedAt: this.now(),
        workspaceSchemaVersion: WORKSPACE_VERSION,
        layout: entry.layout,
      },
      null,
      2,
    );
  }

  exportAll(): string {
    return JSON.stringify(
      {
        kind: 'nai.lattice.layouts',
        version: 1,
        exportedAt: this.now(),
        workspaceSchemaVersion: WORKSPACE_VERSION,
        layouts: this.document.layouts,
      },
      null,
      2,
    );
  }

  /**
   * Accepts a single-layout export or a full library. Invalid layouts are
   * rejected as a whole so an import never partially replaces the library.
   */
  importJson(raw: string): { imported: number; error: string | null } {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      return { imported: 0, error: 'Layout JSON is not valid JSON.' };
    }
    if (!isRecord(parsed)) return { imported: 0, error: 'Layout JSON must be an object.' };
    if (
      parsed['workspaceSchemaVersion'] !== undefined &&
      parsed['workspaceSchemaVersion'] !== WORKSPACE_VERSION
    ) {
      return {
        imported: 0,
        error: `Layout uses workspace schema ${String(parsed['workspaceSchemaVersion'])}; this dashboard supports v${WORKSPACE_VERSION}.`,
      };
    }

    if (parsed['kind'] === 'nai.lattice.layout') {
      const layout = readNamedLayout({
        id: `import-${Date.now().toString(36)}`,
        name: parsed['name'] ?? 'Imported layout',
        savedAt: this.now(),
        layout: parsed['layout'],
      });
      if (layout === null) return { imported: 0, error: 'Imported layout is invalid or references unknown modules.' };
      this.document = {
        version: 1,
        layouts: [layout, ...this.document.layouts].slice(0, MAX_NAMED_LAYOUTS),
      };
      this.persist();
      return { imported: 1, error: null };
    }

    if (parsed['kind'] !== 'nai.lattice.layouts' || !Array.isArray(parsed['layouts'])) {
      return { imported: 0, error: 'This file is not a NAI Lattice layout export.' };
    }
    const imported: NamedLayout[] = [];
    for (const entry of parsed['layouts'].slice(0, MAX_NAMED_LAYOUTS)) {
      const layout = readNamedLayout(entry);
      if (layout !== null) imported.push(layout);
    }
    if (imported.length === 0) {
      return { imported: 0, error: 'The layout export did not contain a valid layout.' };
    }
    this.document = {
      version: 1,
      layouts: [...imported, ...this.document.layouts].slice(0, MAX_NAMED_LAYOUTS),
    };
    this.persist();
    return { imported: imported.length, error: null };
  }

  clear(): void {
    this.document = emptyDocument();
    if (this.storage === null) return;
    try {
      this.storage.removeItem(LAYOUT_LIBRARY_KEY);
    } catch {
      // Ignore.
    }
  }
}
