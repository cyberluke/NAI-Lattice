import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeTickerConfig, TICKER_STORAGE_KEY, type TickerStorageLike } from '../src/ticker/config';
import { TickerEngine, type TickerElements } from '../src/ticker/engine';

class FakeScheduler {
  private nextId = 1;
  private readonly pending = new Map<number, FrameRequestCallback>();
  time = 0;

  readonly schedule = (callback: FrameRequestCallback): number => {
    const id = this.nextId++;
    this.pending.set(id, callback);
    return id;
  };

  readonly cancel = (id: number): void => {
    this.pending.delete(id);
  };

  get pendingCount(): number {
    return this.pending.size;
  }

  step(ms: number): void {
    this.time += ms;
    const callbacks = [...this.pending.values()];
    this.pending.clear();
    for (const callback of callbacks) callback(this.time);
  }
}

interface MountedTicker extends TickerElements {
  setViewportWidth(width: number): void;
  setContentWidth(width: number): void;
}

function mountTicker(contentWidth: number, viewportWidth: number): MountedTicker {
  const host = document.createElement('span');
  const viewport = document.createElement('span');
  const content = document.createElement('span');
  content.textContent = 'a long value that must scroll';
  viewport.appendChild(content);
  host.appendChild(viewport);
  document.body.appendChild(host);

  let cw = contentWidth;
  let vw = viewportWidth;
  Object.defineProperty(viewport, 'clientWidth', {
    configurable: true,
    get: () => vw,
  });
  Object.defineProperty(content, 'scrollWidth', {
    configurable: true,
    get: () => cw,
  });
  Object.defineProperty(content, 'offsetWidth', {
    configurable: true,
    get: () => cw,
  });
  viewport.getBoundingClientRect = () =>
    ({ width: vw, height: 18, top: 0, left: 0, right: vw, bottom: 18, x: 0, y: 0 }) as DOMRect;
  content.getBoundingClientRect = () =>
    ({ width: cw, height: 18, top: 0, left: 0, right: cw, bottom: 18, x: 0, y: 0 }) as DOMRect;

  return {
    host,
    viewport,
    content,
    setViewportWidth: (width) => {
      vw = width;
    },
    setContentWidth: (width) => {
      cw = width;
    },
  };
}

function memoryStorage(): TickerStorageLike & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
  };
}

let scheduler: FakeScheduler;
let engine: TickerEngine;
const cleanups: Array<() => void> = [];

function createEngine(storage = memoryStorage()): TickerEngine {
  scheduler = new FakeScheduler();
  return new TickerEngine({
    now: () => scheduler.time,
    scheduleFrame: scheduler.schedule,
    cancelFrame: scheduler.cancel,
    document,
    window,
    storage,
    broadcast: false,
    systemReducedMotion: () => false,
    config: normalizeTickerConfig(null),
  });
}

beforeEach(() => {
  engine = createEngine();
});

afterEach(() => {
  engine.dispose();
  for (const cleanup of cleanups.splice(0)) cleanup();
  document.body.innerHTML = '';
});

describe('TickerEngine', () => {
  it('registers a value, measures overflow and starts exactly one shared frame loop', () => {
    const a = mountTicker(400, 100);
    const b = mountTicker(400, 100);
    const c = mountTicker(104, 100);
    const ha = engine.register(a, { category: 'path' });
    const hb = engine.register(b, { category: 'trace' });
    const hc = engine.register(c, { category: 'component' });

    expect(a.host.dataset.tickerOverflow).toBe('true');
    expect(c.host.dataset.tickerOverflow).toBe('false');
    expect(scheduler.pendingCount).toBe(1);

    scheduler.step(0);
    expect(scheduler.pendingCount).toBe(1);
    expect(engine.snapshot().entries).toHaveLength(3);
    expect(engine.snapshot().entries.filter((entry) => entry.eligible)).toHaveLength(2);

    ha.destroy();
    hb.destroy();
    hc.destroy();
    expect(engine.snapshot().entries).toHaveLength(0);
    expect(scheduler.pendingCount).toBe(0);
    expect(a.host.dataset.tickerState).toBeUndefined();
  });

  it('moves equal fields in lockstep at constant velocity', () => {
    const a = mountTicker(340, 100);
    const b = mountTicker(340, 100);
    engine.register(a, { category: 'component' });
    engine.register(b, { category: 'component' });

    scheduler.step(0);
    scheduler.step(2_000);
    scheduler.step(1_000);

    const [ea, eb] = engine.snapshot().entries;
    expect(ea.state).toBe('scrolling');
    expect(ea.x).toBeCloseTo(24, 5);
    expect(eb.x).toBeCloseTo(ea.x, 5);
    expect(a.content.style.transform).not.toBe('');
    expect(a.content.style.transform).toBe(b.content.style.transform);
    expect(a.content.style.willChange).toBe('transform');

    scheduler.step(9_000); // total 12 s = 2 s pause + 10 s travel for 240 px
    expect(engine.snapshot().entries[0].state).toBe('end-hold');
    expect(engine.snapshot().entries[0].x).toBeCloseTo(240, 5);
    expect(a.host.dataset.tickerAtEnd).toBe('true');
    scheduler.step(3_000); // past the 2 s end hold -> reset to the reading pause
    expect(engine.snapshot().entries[0].state).toBe('waiting');
    expect(a.host.dataset.tickerAtEnd).toBeUndefined();
  });

  it('pauses on interaction and resumes from the same phase without a jump', () => {
    const a = mountTicker(340, 100);
    const handle = engine.register(a, { category: 'trace' });
    scheduler.step(0);
    scheduler.step(3_000);
    const before = engine.snapshot().entries[0].x;
    expect(before).toBeGreaterThan(0);

    handle.setHovered(true);
    const paused = engine.snapshot().entries[0];
    expect(paused.state).toBe('paused');
    expect(paused.x).toBeCloseTo(before, 5);
    expect(scheduler.pendingCount).toBe(0);
    scheduler.step(5_000);
    expect(engine.snapshot().entries[0].x).toBeCloseTo(before, 5);

    handle.setHovered(false);
    expect(scheduler.pendingCount).toBe(1);
    scheduler.step(1_000);
    expect(engine.snapshot().entries[0].x).toBeCloseTo(before + 24, 5);
  });

  it('freezes on global pause and resumes without losing phase', () => {
    const a = mountTicker(340, 100);
    engine.register(a, { category: 'trace' });
    scheduler.step(0);
    scheduler.step(4_000);
    const before = engine.snapshot().entries[0].x;

    engine.setGlobalPaused(true);
    expect(engine.isGlobalPaused()).toBe(true);
    expect(engine.snapshot().entries[0].state).toBe('paused');
    expect(scheduler.pendingCount).toBe(0);

    scheduler.step(30_000);
    expect(engine.snapshot().entries[0].x).toBeCloseTo(before, 5);

    engine.setGlobalPaused(false);
    scheduler.step(1_000);
    expect(engine.snapshot().entries[0].x).toBeCloseTo(before + 24, 5);
  });

  it('stops for disabled config and reduced motion, and restores on reset', () => {
    const a = mountTicker(340, 100);
    engine.register(a, { category: 'component' });
    scheduler.step(0);

    engine.setConfig({ enabled: false });
    expect(engine.snapshot().entries[0].state).toBe('disabled');
    expect(a.content.style.transform).toBe('');
    expect(scheduler.pendingCount).toBe(0);

    engine.setConfig({ enabled: true, reducedMotion: 'on' });
    expect(engine.snapshot().entries[0].state).toBe('static');
    expect(scheduler.pendingCount).toBe(0);

    engine.setConfig({ reducedMotion: 'off' });
    expect(scheduler.pendingCount).toBe(1);
    scheduler.step(0);
    scheduler.step(3_000);
    expect(engine.snapshot().entries[0].state).toBe('scrolling');
  });

  it('suspends while the document is hidden and consumes no frames', () => {
    const a = mountTicker(340, 100);
    engine.register(a, { category: 'component' });
    scheduler.step(0);

    const original = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden');
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    cleanups.push(() => {
      delete (document as unknown as { hidden?: boolean }).hidden;
      if (original !== undefined) Object.defineProperty(Document.prototype, 'hidden', original);
    });
    document.dispatchEvent(new Event('visibilitychange'));

    expect(engine.snapshot().documentHidden).toBe(true);
    expect(engine.snapshot().entries[0].state).toBe('suspended');
    expect(scheduler.pendingCount).toBe(0);

    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(engine.snapshot().documentHidden).toBe(false);
    expect(scheduler.pendingCount).toBe(1);
  });

  it('pauses while text is selected and resumes from the same phase', () => {
    const a = mountTicker(340, 100);
    engine.register(a, { category: 'trace' });
    scheduler.step(0);
    scheduler.step(3_000);
    const before = engine.snapshot().entries[0].x;

    const fakeSelection = {
      rangeCount: 1,
      isCollapsed: false,
      containsNode: () => true,
    };
    const selectionSpy = vi
      .spyOn(document, 'getSelection')
      .mockReturnValue(fakeSelection as unknown as Selection);
    document.dispatchEvent(new Event('selectionchange'));
    expect(engine.snapshot().entries[0].state).toBe('selected');
    expect(scheduler.pendingCount).toBe(0);

    fakeSelection.containsNode = () => false;
    document.dispatchEvent(new Event('selectionchange'));
    expect(engine.snapshot().entries[0].state).not.toBe('selected');
    expect(scheduler.pendingCount).toBe(1);
    scheduler.step(1_000);
    expect(engine.snapshot().entries[0].x).toBeCloseTo(before + 24, 5);
    selectionSpy.mockRestore();
  });

  it('supports interaction-only mode: still until hovered, then scrolls', () => {
    engine.setConfig({ mode: 'interaction' });
    const a = mountTicker(340, 100);
    const handle = engine.register(a, { category: 'component' });
    scheduler.step(0);
    expect(engine.snapshot().entries[0].state).toBe('waiting');
    expect(engine.snapshot().entries[0].x).toBe(0);
    expect(scheduler.pendingCount).toBe(0);

    handle.setHovered(true);
    expect(scheduler.pendingCount).toBe(1);
    scheduler.step(0);
    scheduler.step(2_500);
    expect(engine.snapshot().entries[0].state).toBe('scrolling');
    expect(engine.snapshot().entries[0].x).toBeCloseTo(12, 5);

    handle.setHovered(false);
    expect(engine.snapshot().entries[0].state).toBe('waiting');
    expect(engine.snapshot().entries[0].x).toBe(0);
    expect(scheduler.pendingCount).toBe(0);
  });

  it('honours per-category eligibility without touching other categories', () => {
    engine.setConfig({ categories: { component: false } });
    const a = mountTicker(340, 100);
    engine.register(a, { category: 'component' });
    scheduler.step(0);
    expect(engine.snapshot().entries[0].state).toBe('disabled');
    expect(engine.snapshot().entries[0].eligible).toBe(false);
    expect(engine.getConfig().categories.trace).toBe(true);
  });

  it('re-measures on resize and keeps the visible position without reflow', () => {
    let resizeCallback: ResizeObserverCallback | null = null;
    class FakeResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallback = callback;
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    const original = Object.getOwnPropertyDescriptor(window, 'ResizeObserver');
    Object.defineProperty(window, 'ResizeObserver', {
      configurable: true,
      value: FakeResizeObserver,
    });
    cleanups.push(() => {
      if (original !== undefined) {
        Object.defineProperty(window, 'ResizeObserver', original);
      } else {
        delete (window as unknown as { ResizeObserver?: unknown }).ResizeObserver;
      }
    });
    engine.dispose();
    engine = createEngine();
    const a = mountTicker(340, 100);
    engine.register(a, { category: 'component' });
    scheduler.step(0);
    scheduler.step(3_000);
    const before = engine.snapshot().entries[0].x;
    expect(before).toBeGreaterThan(0);

    a.setViewportWidth(250);
    expect(resizeCallback).not.toBeNull();
    const triggerResize = resizeCallback as ResizeObserverCallback | null;
    triggerResize?.(
      [{ target: a.host } as unknown as ResizeObserverEntry],
      {} as ResizeObserver,
    );
    scheduler.step(0);

    const resized = engine.snapshot().entries[0];
    expect(resized.overflowPx).toBe(90);
    expect(resized.x).toBeLessThanOrEqual(90);
    expect(resized.x).toBeCloseTo(before, 5);
    expect(a.content.style.transform).not.toBe('');
  });

  it('does not accumulate registrations across repeated mount/destroy cycles', () => {
    for (let index = 0; index < 25; index += 1) {
      const mounted = mountTicker(400, 100);
      const handle = engine.register(mounted, { category: 'path' });
      scheduler.step(0);
      handle.destroy();
      mounted.host.remove();
    }
    expect(engine.snapshot().entries).toHaveLength(0);
    expect(scheduler.pendingCount).toBe(0);

    const remaining = mountTicker(400, 100);
    engine.register(remaining, { category: 'path' });
    expect(engine.snapshot().entries).toHaveLength(1);
  });

  it('propagates config and global pause across same-origin windows', () => {
    class FakeBroadcastChannel {
      static instances: FakeBroadcastChannel[] = [];
      onmessage: ((event: MessageEvent) => void) | null = null;

      constructor(public readonly name: string) {
        FakeBroadcastChannel.instances.push(this);
      }

      postMessage(data: unknown): void {
        for (const channel of FakeBroadcastChannel.instances) {
          if (channel !== this) channel.onmessage?.({ data } as MessageEvent);
        }
      }

      close(): void {}
    }

    const original = Object.getOwnPropertyDescriptor(window, 'BroadcastChannel');
    Object.defineProperty(window, 'BroadcastChannel', {
      configurable: true,
      value: FakeBroadcastChannel,
    });
    cleanups.push(() => {
      if (original !== undefined) {
        Object.defineProperty(window, 'BroadcastChannel', original);
      } else {
        delete (window as unknown as { BroadcastChannel?: unknown }).BroadcastChannel;
      }
    });

    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      const otherScheduler = new FakeScheduler();
      const other = new TickerEngine({
        now: () => otherScheduler.time,
        scheduleFrame: otherScheduler.schedule,
        cancelFrame: otherScheduler.cancel,
        document,
        window,
        storage: memoryStorage(),
        broadcast: true,
        systemReducedMotion: () => false,
        config: normalizeTickerConfig(null),
      });
      engine.dispose();
      engine = new TickerEngine({
        now: () => scheduler.time,
        scheduleFrame: scheduler.schedule,
        cancelFrame: scheduler.cancel,
        document,
        window,
        storage: memoryStorage(),
        broadcast: true,
        systemReducedMotion: () => false,
        config: normalizeTickerConfig(null),
      });
      vi.setSystemTime(2_000);
      engine.setConfig({ velocityPxPerSecond: 44 });
      expect(other.getConfig().velocityPxPerSecond).toBe(44);

      engine.setGlobalPaused(true);
      expect(other.isGlobalPaused()).toBe(true);
      engine.setGlobalPaused(false);
      expect(other.isGlobalPaused()).toBe(false);
      engine.dispose();
      other.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a deterministic leader epoch when two windows race', () => {
    class FakeBroadcastChannel {
      static instances: FakeBroadcastChannel[] = [];
      onmessage: ((event: MessageEvent) => void) | null = null;

      constructor(public readonly name: string) {
        FakeBroadcastChannel.instances.push(this);
      }

      postMessage(data: unknown): void {
        for (const channel of FakeBroadcastChannel.instances) {
          if (channel !== this) channel.onmessage?.({ data } as MessageEvent);
        }
      }

      close(): void {}
    }

    const original = Object.getOwnPropertyDescriptor(window, 'BroadcastChannel');
    Object.defineProperty(window, 'BroadcastChannel', {
      configurable: true,
      value: FakeBroadcastChannel,
    });
    cleanups.push(() => {
      if (original !== undefined) {
        Object.defineProperty(window, 'BroadcastChannel', original);
      } else {
        delete (window as unknown as { BroadcastChannel?: unknown }).BroadcastChannel;
      }
      FakeBroadcastChannel.instances = [];
    });

    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      const firstScheduler = new FakeScheduler();
      const first = new TickerEngine({
        now: () => firstScheduler.time,
        scheduleFrame: firstScheduler.schedule,
        cancelFrame: firstScheduler.cancel,
        document,
        window,
        storage: memoryStorage(),
        broadcast: true,
        systemReducedMotion: () => false,
        config: normalizeTickerConfig(null),
      });
      vi.advanceTimersByTime(400); // first window becomes leader
      vi.setSystemTime(2_000);
      const secondScheduler = new FakeScheduler();
      const second = new TickerEngine({
        now: () => secondScheduler.time,
        scheduleFrame: secondScheduler.schedule,
        cancelFrame: secondScheduler.cancel,
        document,
        window,
        storage: memoryStorage(),
        broadcast: true,
        systemReducedMotion: () => false,
        config: normalizeTickerConfig(null),
      });
      expect(second.getPhaseReference().epochWallMs).toBe(
        first.getPhaseReference().epochWallMs,
      );

      // A third, larger id must not steal the epoch from the established
      // leader. The buggy path let a leader adopt any later epoch.
      vi.setSystemTime(3_000);
      const impostor = {
        v: 1,
        kind: 'epoch',
        sender: 'zzz',
        epochWallMs: 5_000,
        updatedAt: 3_000,
        config: normalizeTickerConfig(null),
        paused: false,
      };
      for (const channel of FakeBroadcastChannel.instances) {
        channel.onmessage?.({ data: impostor } as MessageEvent);
      }
      expect(first.getPhaseReference().epochWallMs).toBe(1_000);
      expect(second.getPhaseReference().epochWallMs).toBe(1_000);
      first.dispose();
      second.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not restart the reading phase on live value refreshes', () => {
    const a = mountTicker(340, 100);
    const handle = engine.register(a, { category: 'status' });
    scheduler.step(0);
    scheduler.step(1_000); // mid initial pause
    a.setContentWidth(360);
    handle.refresh(); // live update: width changed, phase must survive
    scheduler.step(2_000); // t=3000 -> 2 s pause + 1 s travel
    expect(engine.snapshot().entries[0].state).toBe('scrolling');
    expect(engine.snapshot().entries[0].x).toBeCloseTo(24, 5);

    // Repeated live refreshes while scrolling also continue, never reset.
    for (let index = 0; index < 10; index += 1) {
      scheduler.step(100);
      a.setContentWidth(360 + (index % 2) * 10);
      handle.refresh();
    }
    const after = engine.snapshot().entries[0].x;
    expect(after).toBeGreaterThan(24);
    expect(engine.snapshot().entries[0].state).toBe('scrolling');
  });

  it('persists config and exposes a diagnostics snapshot', () => {    const storage = memoryStorage();
    engine.dispose();
    engine = createEngine(storage);
    engine.setConfig({ velocityPxPerSecond: 33, categories: { trace: false } });
    expect(storage.values.get(TICKER_STORAGE_KEY)).toContain('"velocityPxPerSecond":33');

    const snapshot = engine.snapshot();
    expect(snapshot.schema).toBe(1);
    expect(snapshot.paused).toBe(false);
    expect(snapshot.mode).toBe('continuous');
    expect(engine.getConfig().categories.trace).toBe(false);
    expect(engine.getConfig().categories.span).toBe(true);
  });
});
