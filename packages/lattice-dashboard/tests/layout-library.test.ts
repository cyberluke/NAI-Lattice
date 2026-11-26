import { describe, expect, it } from 'vitest';
import type { SerializedDockview } from 'dockview-core';
import {
  LAYOUT_LIBRARY_KEY,
  LayoutLibrary,
  decodeLayoutLibrary,
  type StorageLike,
} from '../src/workspace/library';
import { WORKSPACE_VERSION } from '../src/workspace/schema';

class MemoryStorage implements StorageLike {
  private values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }

  has(key: string): boolean {
    return this.values.has(key);
  }
}

function layout(moduleType = 'log-tail', instanceId = 'log-tail@1'): SerializedDockview {
  return {
    grid: {
      root: { type: 'branch', data: [] },
      height: 800,
      width: 1400,
      orientation: 'HORIZONTAL',
    },
    panels: {
      [instanceId]: {
        id: instanceId,
        contentComponent: 'module',
        title: 'Log Tail',
        params: { moduleType, instanceId },
      },
    },
  } as unknown as SerializedDockview;
}

describe('named workspace layouts', () => {
  it('saves, lists, restores and deletes without touching appearance state', () => {
    const storage = new MemoryStorage();
    storage.setItem('nai.lattice.appearance.v1', 'keep-my-colours');
    const library = new LayoutLibrary(storage, () => '2026-11-26T01:00:00.000Z');
    const saved = library.save('Trading desk', layout());
    expect(saved).not.toBeNull();
    expect(saved?.name).toBe('Trading desk');
    expect(library.list()).toHaveLength(1);
    expect(library.get(saved?.id ?? '')?.savedAt).toBe('2026-11-26T01:00:00.000Z');
    expect(storage.getItem('nai.lattice.appearance.v1')).toBe('keep-my-colours');

    library.delete(saved?.id ?? '');
    expect(library.list()).toHaveLength(0);
  });

  it('rejects a layout Dockview could never restore', () => {
    const library = new LayoutLibrary(new MemoryStorage());
    const invalid = { grid: { root: { type: 'leaf' } }, panels: {} } as unknown as SerializedDockview;
    expect(library.save('Broken', invalid)).toBeNull();
    expect(library.list()).toHaveLength(0);
  });

  it('exports and imports a single layout with workspace schema version', () => {
    const first = new LayoutLibrary(new MemoryStorage());
    const saved = first.save('Saved', layout());
    const exported = first.exportOne(saved?.id ?? '');
    expect(exported).not.toBeNull();
    const parsed = JSON.parse(exported ?? '{}') as {
      kind: string;
      workspaceSchemaVersion: number;
    };
    expect(parsed.kind).toBe('nai.lattice.layout');
    expect(parsed.workspaceSchemaVersion).toBe(WORKSPACE_VERSION);

    const second = new LayoutLibrary(new MemoryStorage());
    const result = second.importJson(exported ?? '');
    expect(result.error).toBeNull();
    expect(result.imported).toBe(1);
    expect(second.list()[0]?.layout.panels['log-tail@1']).toBeDefined();
  });

  it('imports a full library and rejects a foreign file atomically', () => {
    const source = new LayoutLibrary(new MemoryStorage());
    source.save('One', layout());
    source.save('Two', layout('traces', 'traces@1'));
    const exported = source.exportAll();

    const target = new LayoutLibrary(new MemoryStorage());
    expect(target.importJson(exported).imported).toBe(2);
    expect(target.list()).toHaveLength(2);

    const rejected = target.importJson('{"kind":"not-a-layout","layouts":[]}');
    expect(rejected.imported).toBe(0);
    expect(rejected.error).not.toBeNull();
    expect(target.list()).toHaveLength(2);
  });

  it('rejects a layout exported for a different workspace schema', () => {
    const library = new LayoutLibrary(new MemoryStorage());
    const result = library.importJson(
      JSON.stringify({
        kind: 'nai.lattice.layout',
        workspaceSchemaVersion: 3,
        name: 'Old layout',
        layout: layout(),
      }),
    );
    expect(result.imported).toBe(0);
    expect(result.error).toContain('schema');
  });

  it('archives an unsupported library schema instead of crashing', () => {
    const decoded = decodeLayoutLibrary(
      JSON.stringify({ version: 99, layouts: [{ id: 'x', name: 'x', savedAt: 'x', layout: layout() }] }),
    );
    expect(decoded.reason).toBe('invalid');
    expect(decoded.corruptRaw).not.toBeNull();
  });

  it('keeps storage separate from the saved workspace layout', () => {
    const storage = new MemoryStorage();
    storage.setItem('nai.lattice.workspace.v1', '{"version":4}');
    const library = new LayoutLibrary(storage);
    library.save('Named', layout());
    expect(storage.getItem('nai.lattice.workspace.v1')).toBe('{"version":4}');
    expect(storage.getItem(LAYOUT_LIBRARY_KEY)).not.toBeNull();
  });
});
