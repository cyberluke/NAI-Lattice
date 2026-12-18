import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import { APP_CONTEXT_KEY, type LatticeAppContext } from '../src/app-context';
import { ExtensionCatalog } from '../src/extensions/catalog';
import { ExtensionTelemetryBus } from '../src/extensions/telemetry-bus';
import { Fdc3Adapter } from '../src/interop/adapter';
import { LatticeInteropHub } from '../src/interop/hub';
import { QueryClient } from '../src/query/client';
import { TracesClient } from '../src/query/traces';
import { SignalClient } from '../src/signal/client';
import { InvestigationStore } from '../src/state/investigation';
import { TelemetryFeed, type EventSourceLike } from '../src/telemetry/feed';
import { SummaryStore } from '../src/telemetry/summary';
import WorkspaceDock from '../src/shell/WorkspaceDock.vue';
import {
  WORKSPACE_STATE_URL,
  fetchHostWorkspaceState,
  pushHostWorkspaceState,
  resetBootHostWorkspaceStateCacheForTests,
} from '../src/workspace/host-state';
import { WORKSPACE_STORAGE_KEY, WORKSPACE_VERSION } from '../src/workspace/schema';
import { WorkspaceStore, type StorageLike } from '../src/workspace/store';

class MemoryStorage implements StorageLike {
  private readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

class NoopEventSource implements EventSourceLike {
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  addEventListener(): void {}
  close(): void {}
}

function makeLayout(moduleType: string) {
  const id = `${moduleType}@1`;
  return {
    grid: {
      root: { type: 'branch', data: [{ type: 'leaf', data: { views: [id], activeView: id, id: 'g1' } }] },
      width: 1000,
      height: 700,
      orientation: 'HORIZONTAL',
    },
    panels: {
      [id]: {
        id,
        contentComponent: 'module',
        params: { moduleType, instanceId: id },
        title: moduleType,
      },
    },
    activeGroup: 'g1',
  };
}

function makeContext(): LatticeAppContext {
  const query = new QueryClient();
  const feed = new TelemetryFeed({
    queryClient: query,
    eventSourceFactory: () => new NoopEventSource() as unknown as import('../src/telemetry/feed').EventSourceLike,
  });
  return {
    feed,
    summary: new SummaryStore({ fetchImpl: vi.fn() as unknown as typeof fetch }),
    query,
    traces: new TracesClient({ fetchImpl: vi.fn() as unknown as typeof fetch }),
    signal: new SignalClient({ fetchImpl: vi.fn() as unknown as typeof fetch }),
    interop: new Fdc3Adapter(),
    interopHub: new LatticeInteropHub(),
    investigation: new InvestigationStore(),
    extensions: new ExtensionCatalog({ fetchImpl: vi.fn() as unknown as typeof fetch }),
    extensionTelemetry: new ExtensionTelemetryBus(feed),
  };
}

describe('host workspace state persistence', () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetBootHostWorkspaceStateCacheForTests();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    resetBootHostWorkspaceStateCacheForTests();
  });

  it('saveImmediate cancels pending debounce and notifies host sync synchronously', () => {
    vi.useFakeTimers();
    const storage = new MemoryStorage();
    const onPersist = vi.fn();
    const store = new WorkspaceStore(storage, () => '2026-12-03T21:00:00.000Z', WORKSPACE_STORAGE_KEY, `${WORKSPACE_STORAGE_KEY}.corrupt`, {
      onPersist,
    });

    const first = makeLayout('log-tail') as never;
    const second = makeLayout('overview') as never;
    store.scheduleSave(first, 400);
    expect(storage.getItem(WORKSPACE_STORAGE_KEY)).toBeNull();

    expect(store.saveImmediate(second)).toBe(true);
    expect(storage.getItem(WORKSPACE_STORAGE_KEY)).toContain('overview@1');
    expect(onPersist).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(500);
    expect(storage.getItem(WORKSPACE_STORAGE_KEY)).toContain('overview@1');
    expect(onPersist).toHaveBeenCalledTimes(1);
  });

  it('migrates a valid legacy layout key only when primary key is missing', () => {
    const storage = new MemoryStorage();
    const legacy = JSON.stringify({
      version: WORKSPACE_VERSION,
      savedAt: '2026-12-01T00:00:00.000Z',
      layout: makeLayout('traces'),
    });
    storage.setItem('nai.lattice.workspace.v1', legacy);

    const store = new WorkspaceStore(storage, () => '2026-12-03T21:00:00.000Z', WORKSPACE_STORAGE_KEY, `${WORKSPACE_STORAGE_KEY}.corrupt`, {
      legacyKeys: ['nai.lattice.workspace.v1'],
    });
    const loaded = store.load();
    expect(loaded.reason).toBe('ok');
    expect(loaded.layout?.panels['traces@1']).toBeDefined();
    expect(storage.getItem(WORKSPACE_STORAGE_KEY)).toContain('traces@1');
  });

  it('fetchHostWorkspaceState and pushHostWorkspaceState serialize cleanly and pass keepalive', async () => {
    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        expect(String(url)).toBe(WORKSPACE_STATE_URL);
        expect(init.keepalive).toBe(true);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ schema: 1, updatedAt: '123', preset: 'saigon', workspaces: {} }),
        { status: 200 },
      );
    });

    const fetched = await fetchHostWorkspaceState(fetchMock as unknown as typeof fetch);
    expect(fetched?.schema).toBe(1);
    expect(fetched?.preset).toBe('saigon');

    const pushed = await pushHostWorkspaceState(
      { preset: 'saigon' },
      { keepalive: true, fetchImpl: fetchMock as unknown as typeof fetch },
    );
    expect(pushed).toBe(true);
  });

  it('persists added modules immediately and restores them from host state after localStorage reset', async () => {
    let serverState: Record<string, unknown> = {
      schema: 1,
      updatedAt: null,
      workspaces: {},
    };
    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url) !== WORKSPACE_STATE_URL) {
        return new Response('{}', { status: 404 });
      }
      if (init?.method === 'POST') {
        const patch = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        const workspaces = {
          ...((serverState['workspaces'] as Record<string, unknown>) ?? {}),
          ...((patch['workspaces'] as Record<string, unknown>) ?? {}),
        };
        serverState = {
          ...serverState,
          ...patch,
          workspaces,
          updatedAt: String(Date.now()),
        };
        return new Response(JSON.stringify({ ok: true, state: serverState }), { status: 200 });
      }
      return new Response(JSON.stringify(serverState), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const ctx1 = makeContext();
    const w1 = mount(WorkspaceDock, {
      global: {
        provide: { [APP_CONTEXT_KEY as symbol]: ctx1 },
      },
    });
    await flushPromises();
    await nextTick();

    const builtin = ctx1.extensions.findBuiltin('errors');
    expect(builtin).toBeDefined();
    w1.vm.addCatalogModule(
      {
        kind: 'builtin',
        key: builtin!.key,
        id: builtin!.id,
        name: builtin!.name,
        vendor: builtin!.vendor,
        version: builtin!.version,
        moduleType: builtin!.moduleType,
        description: builtin!.description,
        intents: [...builtin!.intents],
        contexts: builtin!.contexts,
      },
      null,
    );
    await flushPromises();

    // Immediately present in BOTH localStorage and host state without waiting 400ms!
    const localRaw = window.localStorage.getItem(WORKSPACE_STORAGE_KEY) ?? '';
    expect(localRaw).toContain('errors@2');
    expect(JSON.stringify(serverState)).toContain('errors@2');
    w1.unmount();

    // Simulate NAI OS MSIX update / fresh WebView2 profile wiping localStorage!
    window.localStorage.clear();
    resetBootHostWorkspaceStateCacheForTests();

    const ctx2 = makeContext();
    const w2 = mount(WorkspaceDock, {
      global: {
        provide: { [APP_CONTEXT_KEY as symbol]: ctx2 },
      },
    });
    await flushPromises();
    await nextTick();

    // Restored from host state into both Dockview and localStorage!
    const snapshot = w2.vm.snapshotLayout();
    expect(snapshot?.panels['errors@2']).toBeDefined();
    expect(window.localStorage.getItem(WORKSPACE_STORAGE_KEY)).toContain('errors@2');
    w2.unmount();
  });
});
