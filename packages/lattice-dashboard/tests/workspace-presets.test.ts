import { describe, expect, it } from 'vitest';
import type { SerializedDockview } from 'dockview-core';
import {
  MODULE_TITLES,
  MODULE_TYPES,
  isBuiltinModuleParams,
  isRemoteAppDescriptor,
  validateLayout,
  type RemoteAppDescriptor,
} from '../src/workspace/schema';
import { WorkspaceStore, type StorageLike } from '../src/workspace/store';
import {
  LEGACY_WORKSPACE_PRESET_KEY,
  MARKETS_WORKSPACE_CORRUPT_KEY,
  MARKETS_WORKSPACE_STORAGE_KEY,
  WORKSPACE_PRESET_KEY,
  loadWorkspacePreset,
  saveWorkspacePreset,
  workspaceCorruptKey,
  workspaceStorageKey,
} from '../src/workspace/presets';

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

const REMOTE: RemoteAppDescriptor = {
  appId: 'trading-view-chart',
  title: 'TradingView Chart',
  url: 'https://apps.connectifi-interop.com/sail/tradingviewChart.html',
  origin: 'https://apps.connectifi-interop.com',
};

function layout(
  moduleType = 'log-tail',
  instanceId = 'log-tail@1',
  params: Record<string, unknown> = { moduleType, instanceId },
): SerializedDockview {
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
        title: 'Test',
        params,
      },
    },
  } as unknown as SerializedDockview;
}

describe('remote app descriptor policy', () => {
  it('accepts only an HTTPS, origin-consistent descriptor', () => {
    expect(isRemoteAppDescriptor(REMOTE)).toBe(true);
    expect(isRemoteAppDescriptor({ ...REMOTE, origin: 'https://evil.example' })).toBe(false);
    expect(isRemoteAppDescriptor({ ...REMOTE, url: 'http://apps.connectifi-interop.com/app' })).toBe(false);
    expect(isRemoteAppDescriptor({ ...REMOTE, appId: '' })).toBe(false);
    expect(isRemoteAppDescriptor({ ...REMOTE, title: '' })).toBe(false);
    expect(isRemoteAppDescriptor(null)).toBe(false);
  });

  it('requires remote metadata for remote-app and rejects it elsewhere', () => {
    expect(
      isBuiltinModuleParams({
        moduleType: 'remote-app',
        instanceId: 'remote:trading-view-chart',
        remote: REMOTE,
      }),
    ).toBe(true);
    expect(isBuiltinModuleParams({ moduleType: 'remote-app', instanceId: 'remote:x' })).toBe(false);
    expect(
      isBuiltinModuleParams({
        moduleType: 'markets-chart',
        instanceId: 'markets-chart@1',
        remote: REMOTE,
      }),
    ).toBe(false);
    expect(isBuiltinModuleParams({ moduleType: 'markets-chart', instanceId: 'markets-chart@1' })).toBe(
      true,
    );
  });

  it('validates a persisted remote-app panel and leaves existing module types valid', () => {
    const remoteLayout = layout('remote-app', 'remote:trading-view-chart', {
      moduleType: 'remote-app',
      instanceId: 'remote:trading-view-chart',
      remote: REMOTE,
    });
    expect(validateLayout(remoteLayout)).toBeNull();

    const invalidLayout = layout('remote-app', 'remote:bad', {
      moduleType: 'remote-app',
      instanceId: 'remote:bad',
      remote: { ...REMOTE, url: 'javascript:alert(1)' },
    });
    expect(validateLayout(invalidLayout)).not.toBeNull();

    expect(validateLayout(layout('markets-chart', 'markets-chart@1'))).toBeNull();
  });
});

describe('workspace presets', () => {
  it('persists the selected preset and namespaces storage keys', () => {
    const storage = new MemoryStorage();
    expect(loadWorkspacePreset(storage)).toBe('saigon');
    saveWorkspacePreset('markets', storage);
    expect(storage.getItem(WORKSPACE_PRESET_KEY)).toBe('markets');
    expect(loadWorkspacePreset(storage)).toBe('markets');
    expect(workspaceStorageKey('markets')).toBe(MARKETS_WORKSPACE_STORAGE_KEY);
    expect(workspaceCorruptKey('markets')).toBe(MARKETS_WORKSPACE_CORRUPT_KEY);
    expect(workspaceStorageKey('saigon')).not.toBe(MARKETS_WORKSPACE_STORAGE_KEY);

    storage.setItem(WORKSPACE_PRESET_KEY, 'unknown');
    expect(loadWorkspacePreset(storage)).toBe('saigon');
  });

  it('starts in Lattice even when the legacy v1 preset was Markets', () => {
    const storage = new MemoryStorage();
    storage.setItem(LEGACY_WORKSPACE_PRESET_KEY, 'markets');
    expect(loadWorkspacePreset(storage)).toBe('saigon');
  });

  it('uses a separate store key without touching the canonical workspace key', () => {
    const storage = new MemoryStorage();
    const markets = new WorkspaceStore(
      storage,
      () => '2026-11-26T00:00:00.000Z',
      workspaceStorageKey('markets'),
      workspaceCorruptKey('markets'),
    );
    expect(markets.save(layout('markets-chart', 'markets-chart@1'))).toBe(true);
    expect(storage.has(MARKETS_WORKSPACE_STORAGE_KEY)).toBe(true);
    expect(storage.has(workspaceStorageKey('saigon'))).toBe(false);

    const restored = new WorkspaceStore(
      storage,
      () => '2026-11-26T00:00:00.000Z',
      workspaceStorageKey('markets'),
      workspaceCorruptKey('markets'),
    ).load();
    expect(restored.reason).toBe('ok');
    expect(restored.layout?.panels['markets-chart@1']).toBeDefined();
  });

  it('includes the new Markets/Interop module identities', () => {
    for (const type of [
      'interop-directory',
      'interop-inspector',
      'remote-app',
      'markets-watchlist',
      'markets-chart',
      'markets-company',
      'markets-news',
      'markets-research',
    ] as const) {
      expect(MODULE_TYPES).toContain(type);
      expect(MODULE_TITLES[type].length).toBeGreaterThan(0);
    }
  });
});
