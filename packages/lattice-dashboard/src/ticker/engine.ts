/**
 * NAI synchronized ticker engine (P0 UX addendum §2, §3, §6, §8, §9).
 *
 * One framework-independent engine owns every ticker:
 * - one shared monotonic clock and one rAF loop (started only while at least
 *   one visible ticker needs frames);
 * - one shared ResizeObserver and IntersectionObserver;
 * - constant spatial velocity with global-synchronized phase origins (batch
 *   registrations share the same anchor);
 * - direct transform writes — Vue reactive state is never updated per frame;
 * - suspension for hidden tabs, offscreen rows, collapsed panels, document
 *   visibility and destroyed instances;
 * - persisted configuration and cross-window config/phase exchange over
 *   BroadcastChannel (same-origin popouts and independent dashboard windows).
 *
 * The Vue primitive lives in `NaiTickerText.vue`; it only registers DOM nodes
 * and forwards interaction. All motion decisions stay in this module.
 */

import {
  TICKER_STORAGE_KEY,
  defaultTickerStorage,
  loadTickerConfig,
  normalizeTickerConfig,
  reducedMotionActive,
  saveTickerConfig,
  systemPrefersReducedMotion,
  type TickerCategoryId,
  type TickerConfig,
  type TickerStorageLike,
} from './config';
import { resolveTickerPhase, travelDurationMs, type TickerPhase, type TickerPhaseState } from './phase';
import {
  toPublicConfig,
  type TickerPhaseReference,
  type TickerPublicState,
} from './public';

export type TickerEntryState =
  | 'static'
  | 'waiting'
  | 'scrolling'
  | 'end-hold'
  | 'paused'
  | 'selected'
  | 'suspended'
  | 'disabled';

export type TickerHoldReason = 'hover' | 'focus' | 'pointer' | 'selection';

export interface TickerElements {
  /** Root element (may also contain copy/open affordances). */
  host: HTMLElement;
  /** Clipping viewport whose clientWidth is the available space. */
  viewport: HTMLElement;
  /** Moving text element. */
  content: HTMLElement;
}

export interface TickerRegisterOptions {
  category: TickerCategoryId;
}

export interface TickerHandle {
  readonly id: number;
  /** Text changed: re-measure and restart that field's reading cycle. */
  invalidate(): void;
  /**
   * Live value changed: re-measure and keep the current phase. A telemetry
   * update must not restart the reading pause of a field the user is reading.
   */
  refresh(): void;
  setCategory(category: TickerCategoryId): void;
  setHovered(hovered: boolean): void;
  setFocused(focused: boolean): void;
  hold(reason: TickerHoldReason): void;
  release(reason: TickerHoldReason): void;
  destroy(): void;
}

export interface TickerRuntimeState {
  readonly paused: boolean;
  readonly running: boolean;
  readonly entries: number;
}

export interface TickerEntrySnapshot {
  readonly id: number;
  readonly category: TickerCategoryId;
  readonly state: TickerEntryState;
  readonly eligible: boolean;
  readonly visible: boolean;
  readonly overflowPx: number;
  readonly contentWidth: number;
  readonly viewportWidth: number;
  readonly x: number;
}

export interface TickerSnapshot {
  readonly schema: 1;
  readonly running: boolean;
  readonly paused: boolean;
  readonly documentHidden: boolean;
  readonly reducedMotion: boolean;
  readonly mode: TickerConfig['mode'];
  readonly sharedEpochMs: number;
  readonly sharedNowMs: number;
  readonly entries: readonly TickerEntrySnapshot[];
}

interface Entry extends TickerElements {
  readonly id: number;
  category: TickerCategoryId;
  visible: boolean;
  distance: number;
  contentWidth: number;
  viewportWidth: number;
  rawOverflow: number;
  eligible: boolean;
  state: TickerEntryState;
  anchor: number | null;
  lastX: number;
  atEnd: boolean;
  heldElapsed: number | null;
  pausedElapsed: number | null;
  holds: Set<TickerHoldReason>;
  hovered: boolean;
  focused: boolean;
  measureDirty: boolean;
  measuredAt: number;
  hiddenAt: number | null;
}

export interface TickerEngineOptions {
  now?: () => number;
  scheduleFrame?: (callback: FrameRequestCallback) => number;
  cancelFrame?: (handle: number) => void;
  document?: Document | null;
  window?: Window | null;
  storage?: TickerStorageLike | null;
  config?: TickerConfig;
  systemReducedMotion?: () => boolean;
  broadcast?: boolean;
}

/** Partial config accepted by `setConfig`; categories merge key-by-key. */
export type TickerConfigPatch = Partial<Omit<TickerConfig, 'categories'>> & {
  categories?: Partial<Record<TickerCategoryId, boolean>>;
};

interface BroadcastConfigMessage {
  type: 'config';
  sender: string;
  updatedAt: number;
  config: TickerConfig;
}

interface BroadcastHelloMessage {
  type: 'hello';
  sender: string;
}

interface BroadcastEpochMessage {
  type: 'epoch';
  sender: string;
  epochWallMs: number;
  updatedAt: number;
  config: TickerConfig;
  paused: boolean;
}

interface BroadcastPauseMessage {
  type: 'pause';
  sender: string;
  paused: boolean;
  updatedAt: number;
}

type BroadcastMessage =
  | BroadcastConfigMessage
  | BroadcastHelloMessage
  | BroadcastEpochMessage
  | BroadcastPauseMessage;

const CHANNEL_NAME = 'nai.lattice.ticker.v1';
const MIN_TRANSFORM_DELTA_PX = 0.25;
/**
 * All phase origins are snapped to this shared grid. It is small enough to be
 * visually imperceptible (24 px/s -> 6 px) and large enough that sibling fields
 * mounted in adjacent frames — and fields in another same-origin window that
 * adopted the same epoch — share one origin.
 */
const PHASE_SYNC_QUANTUM_MS = 250;

function randomId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    // Fall through to a non-cryptographic process-unique id.
  }
  return `ticker-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function sameConfig(a: TickerConfig, b: TickerConfig): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function isBroadcastMessage(value: unknown): value is BroadcastMessage {
  if (typeof value !== 'object' || value === null) return false;
  const type = (value as { type?: unknown }).type;
  return type === 'config' || type === 'hello' || type === 'epoch' || type === 'pause';
}

export class TickerEngine {
  private readonly win: Window | null;
  private readonly doc: Document | null;
  private readonly storage: TickerStorageLike | null;
  private readonly now: () => number;
  private readonly scheduleFrame: ((callback: FrameRequestCallback) => number) | null;
  private readonly cancelFrame: ((handle: number) => void) | null;
  private readonly systemReduced: () => boolean;
  private readonly useBroadcast: boolean;

  private config: TickerConfig;
  private configUpdatedAt = 0;
  private readonly entries = new Map<number, Entry>();
  private readonly entryByHost = new Map<Element, Entry>();
  private nextId = 1;
  private frame: number | null = null;
  private globalPaused = false;
  private docHidden = false;
  private hiddenAt: number | null = null;
  private disposed = false;
  private configListeners = new Set<(config: TickerConfig) => void>();
  private runtimeListeners = new Set<(state: TickerRuntimeState) => void>();
  private lastRuntime: TickerRuntimeState = { paused: false, running: false, entries: 0 };

  private resizeObserver: ResizeObserver | null = null;
  private intersectionObserver: IntersectionObserver | null = null;
  private mediaQuery: MediaQueryList | null = null;
  private mediaListener: (() => void) | null = null;

  private channel: BroadcastChannel | null = null;
  private readonly windowId = randomId();
  private leaderId: string | null = null;
  private epochPerf = 0;
  private epochWall = 0;
  private helloTimeout: ReturnType<typeof setTimeout> | null = null;

  private readonly onDocumentVisibility = (): void => {
    if (this.doc === null) return;
    if (this.doc.hidden) {
      this.docHidden = true;
      this.hiddenAt = this.now();
      this.frame !== null && this.cancelFrame?.(this.frame);
      this.frame = null;
      for (const entry of this.entries.values()) {
        if (entry.state !== 'static' && entry.state !== 'disabled') {
          this.applyState(entry, 'suspended');
        }
      }
      this.emitRuntime();
      return;
    }
    this.docHidden = false;
    const now = this.now();
    if (this.hiddenAt !== null) {
      const delta = now - this.hiddenAt;
      for (const entry of this.entries.values()) {
        if (entry.anchor !== null) entry.anchor += delta;
      }
      this.hiddenAt = null;
    }
    this.measureDirtyAll();
    this.ensureLoop();
  };

  private readonly onSelectionChange = (): void => {
    const doc = this.doc;
    if (doc === null || typeof doc.getSelection !== 'function') return;
    const selection = doc.getSelection();
    const hasSelection = selection !== null && selection.rangeCount > 0 && !selection.isCollapsed;
    for (const entry of this.entries.values()) {
      if (!entry.host.isConnected) continue;
      let selected = false;
      if (hasSelection && selection !== null) {
        try {
          selected = selection.containsNode(entry.host, true);
        } catch {
          selected = false;
        }
      }
      if (selected) this.setHold(entry, 'selection', true);
      else this.setHold(entry, 'selection', false);
    }
  };

  private readonly onStorage = (event: StorageEvent): void => {
    if (event.key !== TICKER_STORAGE_KEY || event.newValue === null) return;
    try {
      const next = normalizeTickerConfig(JSON.parse(event.newValue));
      this.applyRemoteConfig(next, Date.now());
    } catch {
      // Another writer produced an unreadable value; keep the active config.
    }
  };

  constructor(options: TickerEngineOptions = {}) {
    this.win =
      options.window ?? (typeof window === 'undefined' ? null : (window as Window));
    this.doc =
      options.document ?? (this.win === null ? null : (this.win.document as Document));
    this.storage = options.storage === undefined ? defaultTickerStorage() : options.storage;
    this.now =
      options.now ??
      (() => {
        if (this.win !== null && typeof this.win.performance?.now === 'function') {
          return this.win.performance.now();
        }
        return Date.now();
      });
    this.systemReduced = options.systemReducedMotion ?? systemPrefersReducedMotion;
    this.config = normalizeTickerConfig(options.config ?? loadTickerConfig(this.storage));

    if (this.win !== null && typeof this.win.requestAnimationFrame === 'function') {
      this.scheduleFrame = options.scheduleFrame ?? this.win.requestAnimationFrame.bind(this.win);
      this.cancelFrame = options.cancelFrame ?? this.win.cancelAnimationFrame.bind(this.win);
    } else {
      this.scheduleFrame = options.scheduleFrame ?? null;
      this.cancelFrame = options.cancelFrame ?? null;
    }

    this.useBroadcast = options.broadcast !== false;
    this.epochPerf = this.now();
    this.epochWall = Date.now();
    this.configUpdatedAt = Date.now();

    this.installObservers();
    this.installDocumentListeners();
    this.installMediaListener();
    this.installBroadcast();
    this.emitRuntime();
  }

  // ---------------------------------------------------------------- config

  getConfig(): TickerConfig {
    return this.config;
  }

  setConfig(patch: TickerConfigPatch): TickerConfig {
    const merged = {
      ...this.config,
      ...patch,
      categories:
        patch.categories === undefined
          ? this.config.categories
          : { ...this.config.categories, ...patch.categories },
    };
    const next = normalizeTickerConfig(merged);
    if (sameConfig(next, this.config)) return this.config;
    const previous = this.config;
    this.config = next;
    this.configUpdatedAt = Date.now();
    if (previous.minOverflowPx !== next.minOverflowPx) this.measureDirtyAll();
    saveTickerConfig(next, this.storage);
    this.broadcast({ type: 'config', sender: this.windowId, updatedAt: this.configUpdatedAt, config: next });
    this.resetCycles();
    if (!this.hasWork()) {
      if (this.frame !== null) {
        this.cancelFrame?.(this.frame);
        this.frame = null;
      }
    } else {
      this.ensureLoop();
    }
    this.emitConfig();
    return this.config;
  }

  resetConfig(): TickerConfig {
    return this.setConfig(normalizeTickerConfig(null));
  }

  setGlobalPaused(paused: boolean): void {
    if (this.globalPaused === paused) return;
    this.applyPaused(paused);
    this.broadcast({
      type: 'pause',
      sender: this.windowId,
      paused,
      updatedAt: Date.now(),
    });
  }

  private applyPaused(paused: boolean): void {
    if (this.globalPaused === paused) return;
    this.globalPaused = paused;
    const sharedNow = this.sharedNow();
    if (paused) {
      if (this.frame !== null) {
        this.cancelFrame?.(this.frame);
        this.frame = null;
      }
      for (const entry of this.entries.values()) {
        entry.pausedElapsed = entry.anchor === null ? null : Math.max(0, sharedNow - entry.anchor);
        if (entry.state !== 'static' && entry.state !== 'disabled') {
          this.applyState(entry, 'paused');
        }
      }
    } else {
      for (const entry of this.entries.values()) {
        if (entry.pausedElapsed !== null) {
          entry.anchor = sharedNow - entry.pausedElapsed;
          entry.pausedElapsed = null;
        }
      }
      this.measureDirtyAll();
      this.ensureLoop();
    }
    this.emitRuntime();
  }

  isGlobalPaused(): boolean {
    return this.globalPaused;
  }

  subscribe(listener: (config: TickerConfig) => void): () => void {
    this.configListeners.add(listener);
    return () => this.configListeners.delete(listener);
  }

  subscribeRuntime(listener: (state: TickerRuntimeState) => void): () => void {
    this.runtimeListeners.add(listener);
    listener(this.lastRuntime);
    return () => this.runtimeListeners.delete(listener);
  }

  /**
   * Public state for module SDKs. Emits on config/pause/reduced-motion changes,
   * not per frame; the phase reference is sampled when the state is built.
   */
  subscribeState(listener: (state: TickerPublicState) => void): () => void {
    let last = '';
    const emit = (): void => {
      const state = this.getPublicState();
      const key = JSON.stringify({
        config: state.config,
        paused: state.paused,
        reducedMotion: state.reducedMotion,
      });
      if (key === last) return;
      last = key;
      listener(state);
    };
    const unsubscribeConfig = this.subscribe(emit);
    const unsubscribeRuntime = this.subscribeRuntime(emit);
    return () => {
      unsubscribeConfig();
      unsubscribeRuntime();
    };
  }

  getPhaseReference(): TickerPhaseReference {
    const sharedNowMs = this.sharedNow();
    return {
      schema: 1,
      // Map the local monotonic epoch into wall time so another context (an
      // iframe or a second window) can align without sharing performance.now().
      epochWallMs: this.epochWall,
      sharedNowMs,
      quantumMs: PHASE_SYNC_QUANTUM_MS,
      velocityPxPerSecond: this.config.velocityPxPerSecond,
    };
  }

  getPublicState(): TickerPublicState {
    return {
      schema: 1,
      config: toPublicConfig(this.config),
      paused: this.globalPaused,
      reducedMotion: reducedMotionActive(this.config, this.systemReduced()),
      phase: this.getPhaseReference(),
    };
  }

  // ------------------------------------------------------------- lifecycle

  register(elements: TickerElements, options: TickerRegisterOptions): TickerHandle {
    const id = this.nextId++;
    const entry: Entry = {
      ...elements,
      id,
      category: options.category,
      visible: true,
      distance: 0,
      contentWidth: 0,
      viewportWidth: 0,
      rawOverflow: 0,
      eligible: false,
      state: 'static',
      anchor: null,
      lastX: 0,
      atEnd: false,
      heldElapsed: null,
      pausedElapsed: null,
      holds: new Set(),
      hovered: false,
      focused: false,
      measureDirty: true,
      measuredAt: 0,
      hiddenAt: null,
    };
    this.entries.set(id, entry);
    this.entryByHost.set(entry.host, entry);
    entry.host.dataset.tickerState = 'static';
    this.resizeObserver?.observe(entry.host);
    this.intersectionObserver?.observe(entry.host);
    this.measureEntry(entry, true);
    this.evaluate(entry, this.now());
    this.ensureLoop();
    this.emitRuntime();

    return {
      id,
      invalidate: () => {
        if (!this.entries.has(id)) return;
        this.measureEntry(entry, true);
        entry.anchor = null;
        this.evaluate(entry, this.now());
        this.ensureLoop();
      },
      refresh: () => {
        if (!this.entries.has(id)) return;
        this.measureEntry(entry, false);
        this.evaluate(entry, this.now());
        this.ensureLoop();
      },
      setCategory: (category: TickerCategoryId) => {
        if (!this.entries.has(id) || entry.category === category) return;
        entry.category = category;
        entry.measureDirty = true;
        this.evaluate(entry, this.now());
        this.ensureLoop();
      },
      setHovered: (hovered: boolean) => {
        if (!this.entries.has(id) || entry.hovered === hovered) return;
        entry.hovered = hovered;
        if (this.config.mode === 'interaction') {
          if (!hovered && !entry.focused) {
            entry.anchor = null;
            this.applyX(entry, 0);
          }
          this.evaluate(entry, this.now());
          this.ensureLoop();
        } else {
          this.setHold(entry, 'hover', hovered);
        }
      },
      setFocused: (focused: boolean) => {
        if (!this.entries.has(id) || entry.focused === focused) return;
        entry.focused = focused;
        if (this.config.mode === 'interaction') {
          if (!focused && !entry.hovered) {
            entry.anchor = null;
            this.applyX(entry, 0);
          }
          this.evaluate(entry, this.now());
          this.ensureLoop();
        } else {
          this.setHold(entry, 'focus', focused);
        }
      },
      hold: (reason: TickerHoldReason) => this.setHold(entry, reason, true),
      release: (reason: TickerHoldReason) => this.setHold(entry, reason, false),
      destroy: () => this.unregister(id),
    };
  }

  unregister(id: number): void {
    const entry = this.entries.get(id);
    if (entry === undefined) return;
    this.resizeObserver?.unobserve(entry.host);
    this.intersectionObserver?.unobserve(entry.host);
    this.entryByHost.delete(entry.host);
    this.entries.delete(id);
    entry.content.style.transform = '';
    entry.content.style.willChange = '';
    if (entry.host.isConnected) {
      delete entry.host.dataset.tickerState;
      delete entry.host.dataset.tickerOverflow;
      delete entry.host.dataset.tickerEligible;
      delete entry.host.dataset.tickerAtEnd;
    }
    if (this.entries.size === 0 && this.frame !== null) {
      this.cancelFrame?.(this.frame);
      this.frame = null;
    }
    this.emitRuntime();
  }

  dispose(): void {
    this.disposed = true;
    if (this.frame !== null) {
      this.cancelFrame?.(this.frame);
      this.frame = null;
    }
    for (const id of [...this.entries.keys()]) this.unregister(id);
    this.resizeObserver?.disconnect();
    this.intersectionObserver?.disconnect();
    this.resizeObserver = null;
    this.intersectionObserver = null;
    this.uninstallMediaListener();
    if (this.doc !== null) {
      this.doc.removeEventListener('visibilitychange', this.onDocumentVisibility);
      this.doc.removeEventListener('selectionchange', this.onSelectionChange);
    }
    this.win?.removeEventListener('storage', this.onStorage);
    if (this.helloTimeout !== null) clearTimeout(this.helloTimeout);
    this.helloTimeout = null;
    this.channel?.close();
    this.channel = null;
  }

  // ------------------------------------------------------------ diagnostics

  /** Milliseconds on the shared phase clock (leader epoch across windows). */
  private sharedNow(): number {
    return this.now() - this.epochPerf;
  }

  snapshot(): TickerSnapshot {
    return {
      schema: 1,
      running: this.frame !== null,
      paused: this.globalPaused,
      documentHidden: this.docHidden,
      reducedMotion: reducedMotionActive(this.config, this.systemReduced()),
      mode: this.config.mode,
      sharedEpochMs: Math.round(this.epochPerf),
      sharedNowMs: Math.round(this.sharedNow()),
      entries: [...this.entries.values()].map((entry) => ({
        id: entry.id,
        category: entry.category,
        state: entry.state,
        eligible: entry.eligible,
        visible: entry.visible,
        overflowPx: Math.round(entry.distance * 100) / 100,
        contentWidth: Math.round(entry.contentWidth),
        viewportWidth: Math.round(entry.viewportWidth),
        x: Math.round(entry.lastX * 100) / 100,
      })),
    };
  }

  // ---------------------------------------------------------------- frame

  private ensureLoop(): void {
    if (this.disposed) return;
    if (this.globalPaused || this.docHidden || !this.hasWork()) {
      if (this.frame !== null) {
        this.cancelFrame?.(this.frame);
        this.frame = null;
        this.emitRuntime();
      }
      return;
    }
    if (this.frame !== null) return;
    if (this.scheduleFrame === null) return;
    this.frame = this.scheduleFrame(() => this.tick());
    this.emitRuntime();
  }

  private hasWork(): boolean {
    if (!this.config.enabled) return false;
    if (reducedMotionActive(this.config, this.systemReduced())) return false;
    for (const entry of this.entries.values()) {
      // Interaction-only fields waiting for hover have no anchor and must not
      // keep the shared frame loop alive.
      if (entry.state === 'waiting' && entry.anchor === null) continue;
      if (entry.state === 'waiting' || entry.state === 'scrolling' || entry.state === 'end-hold') {
        return true;
      }
      // A dirty visible entry needs one measurement/evaluation frame.
      if (entry.measureDirty && entry.visible) return true;
    }
    return false;
  }

  private tick(): void {
    this.frame = null;
    if (this.disposed) return;
    if (this.globalPaused || this.docHidden) {
      this.emitRuntime();
      return;
    }
    const now = this.now();
    for (const entry of this.entries.values()) {
      this.maybeMeasure(entry, now);
      this.evaluate(entry, now);
    }
    if (this.hasWork() && !this.globalPaused && !this.docHidden) {
      this.frame = this.scheduleFrame?.(() => this.tick()) ?? null;
    }
    this.emitRuntime();
  }

  private evaluate(entry: Entry, now: number): void {
    const config = this.config;
    const categoryEnabled = config.categories[entry.category] !== false;
    const reduced = reducedMotionActive(config, this.systemReduced());

    if (!config.enabled || !categoryEnabled) {
      entry.anchor = null;
      this.applyX(entry, 0);
      this.applyState(entry, 'disabled');
      return;
    }
    if (reduced || entry.distance <= 0) {
      entry.anchor = null;
      this.applyX(entry, 0);
      this.applyState(entry, 'static');
      return;
    }
    if (!entry.eligible) {
      entry.anchor = null;
      this.applyX(entry, 0);
      this.applyState(entry, 'static');
      return;
    }
    if (!entry.visible) {
      this.applyState(entry, 'suspended');
      return;
    }
    if (this.globalPaused) {
      this.applyState(entry, 'paused');
      return;
    }
    if (entry.holds.size > 0) {
      this.applyState(entry, entry.holds.has('selection') ? 'selected' : 'paused');
      return;
    }
    if (config.mode === 'interaction' && !entry.hovered && !entry.focused) {
      entry.anchor = null;
      this.applyX(entry, 0);
      this.applyState(entry, 'waiting');
      return;
    }

    if (entry.anchor === null) {
      const sharedNow = now - this.epochPerf;
      entry.anchor = Math.floor(sharedNow / PHASE_SYNC_QUANTUM_MS) * PHASE_SYNC_QUANTUM_MS;
    }
    const elapsed = Math.max(0, now - this.epochPerf - entry.anchor);
    const phase = resolveTickerPhase(elapsed, entry.distance, {
      velocityPxPerSecond: config.velocityPxPerSecond,
      initialPauseMs: config.initialPauseMs,
      endPauseMs: config.endPauseMs,
    });
    this.applyX(entry, phase.x);
    this.applyState(entry, phase.state);
  }

  private applyX(entry: Entry, x: number): void {
    const next = Math.max(0, Math.min(entry.distance, x));
    const atEnd = entry.distance > 0 && next >= entry.distance - 0.5;
    if (atEnd !== entry.atEnd) {
      entry.atEnd = atEnd;
      if (atEnd) entry.host.dataset.tickerAtEnd = 'true';
      else delete entry.host.dataset.tickerAtEnd;
    }
    if (Math.abs(next - entry.lastX) < MIN_TRANSFORM_DELTA_PX && !(next === 0 && entry.lastX !== 0)) {
      return;
    }
    entry.lastX = next;
    entry.content.style.transform = next > 0.05 ? `translate3d(${(-next).toFixed(2)}px, 0, 0)` : '';
  }

  private applyState(entry: Entry, state: TickerEntryState): void {
    if (entry.state === state) return;
    entry.state = state;
    entry.host.dataset.tickerState = state;
    entry.content.style.willChange = state === 'scrolling' ? 'transform' : '';
  }

  // ------------------------------------------------------------ measurement

  private installObservers(): void {
    if (this.win === null) return;
    const win = this.win as Window & {
      ResizeObserver?: typeof ResizeObserver;
      IntersectionObserver?: typeof IntersectionObserver;
    };
    const ResizeObserverCtor =
      win.ResizeObserver ?? (typeof ResizeObserver === 'undefined' ? undefined : ResizeObserver);
    if (typeof ResizeObserverCtor === 'function') {
      this.resizeObserver = new ResizeObserverCtor(() => {
        for (const entry of this.entryByHost.values()) entry.measureDirty = true;
        this.ensureLoop();
      });
    }
    const IntersectionObserverCtor =
      win.IntersectionObserver ??
      (typeof IntersectionObserver === 'undefined' ? undefined : IntersectionObserver);
    if (typeof IntersectionObserverCtor === 'function') {
      this.intersectionObserver = new IntersectionObserverCtor(
        (records: IntersectionObserverEntry[]) => {
          const now = this.now();
          for (const record of records) {
            const entry = this.entryByHost.get(record.target);
            if (entry === undefined) continue;
            const visible = record.isIntersecting;
            if (visible === entry.visible) continue;
            if (!visible) {
              entry.hiddenAt = now;
            } else if (entry.hiddenAt !== null) {
              // Freeze the phase while hidden instead of teleporting on return.
              if (entry.anchor !== null) entry.anchor += now - entry.hiddenAt;
              entry.hiddenAt = null;
            }
            entry.visible = visible;
            entry.measureDirty = true;
            this.evaluate(entry, now);
          }
          this.ensureLoop();
        },
        { threshold: 0 },
      );
    }
  }

  private installDocumentListeners(): void {
    if (this.doc === null) return;
    this.docHidden = this.doc.hidden;
    this.doc.addEventListener('visibilitychange', this.onDocumentVisibility);
    this.doc.addEventListener('selectionchange', this.onSelectionChange);
    this.win?.addEventListener('storage', this.onStorage);
    const fonts = this.doc.fonts;
    if (fonts !== undefined && typeof fonts.ready?.then === 'function') {
      void fonts.ready.then(() => {
        if (this.disposed) return;
        this.measureDirtyAll();
        this.ensureLoop();
      });
    }
  }

  private installMediaListener(): void {
    if (this.win === null || typeof this.win.matchMedia !== 'function') return;
    try {
      this.mediaQuery = this.win.matchMedia('(prefers-reduced-motion: reduce)');
    } catch {
      return;
    }
    if (this.mediaQuery === null) return;
    this.mediaListener = () => {
      this.measureDirtyAll();
      this.resetCycles();
      this.emitConfig();
    };
    if (typeof this.mediaQuery.addEventListener === 'function') {
      this.mediaQuery.addEventListener('change', this.mediaListener);
    } else if (typeof this.mediaQuery.addListener === 'function') {
      this.mediaQuery.addListener(this.mediaListener);
    }
  }

  private uninstallMediaListener(): void {
    if (this.mediaQuery === null || this.mediaListener === null) return;
    if (typeof this.mediaQuery.removeEventListener === 'function') {
      this.mediaQuery.removeEventListener('change', this.mediaListener);
    } else if (typeof this.mediaQuery.removeListener === 'function') {
      this.mediaQuery.removeListener(this.mediaListener);
    }
    this.mediaQuery = null;
    this.mediaListener = null;
  }

  private measureDirtyAll(): void {
    for (const entry of this.entries.values()) entry.measureDirty = true;
  }

  private maybeMeasure(entry: Entry, now: number): void {
    if (entry.measureDirty) {
      this.measureEntry(entry, false);
      return;
    }
    // A slow re-arm cadence catches text that changes width without a DOM
    // resize (font swaps, late layout) while a shared loop is already running.
    if (entry.state === 'static' && now - entry.measuredAt >= this.config.resetIntervalMs) {
      this.measureEntry(entry, false);
    }
  }

  /**
   * Measures the actual rendered text. Reads happen only here (registration,
   * resize, invalidation, or the slow re-arm), never in the frame transform
   * path.
   */
  private measureEntry(entry: Entry, restart: boolean): void {
    entry.measureDirty = false;
    entry.measuredAt = this.now();

    const viewportRect = entry.viewport.getBoundingClientRect();
    const contentRect = entry.content.getBoundingClientRect();
    let viewportWidth = Math.max(0, viewportRect.width || entry.viewport.clientWidth || 0);
    let contentWidth = Math.max(
      contentRect.width || 0,
      entry.content.scrollWidth || 0,
      entry.content.offsetWidth || 0,
    );
    // A display:none tab reports zero; keep the last known geometry instead of
    // incorrectly marking the field as fitting.
    if (viewportWidth <= 0 && entry.viewportWidth > 0) {
      viewportWidth = entry.viewportWidth;
      contentWidth = entry.contentWidth;
    }

    const previousDistance = entry.distance;
    const previousState = entry.state;
    const rawOverflow = Math.max(0, contentWidth - viewportWidth);
    const distance = rawOverflow >= this.config.minOverflowPx ? rawOverflow : 0;
    const eligible =
      this.config.enabled &&
      this.config.categories[entry.category] !== false &&
      !reducedMotionActive(this.config, this.systemReduced()) &&
      distance > 0;

    entry.viewportWidth = Math.ceil(viewportWidth);
    entry.contentWidth = Math.ceil(contentWidth);
    entry.rawOverflow = Math.ceil(rawOverflow);
    entry.distance = Math.ceil(distance);
    entry.eligible = eligible;
    entry.host.dataset.tickerOverflow = String(rawOverflow >= this.config.minOverflowPx);
    entry.host.dataset.tickerEligible = String(eligible);

    if (entry.distance <= 0) {
      entry.anchor = null;
      this.applyX(entry, 0);
      return;
    }
    if (restart || entry.distance !== previousDistance || !eligible) {
      if (eligible && entry.distance !== previousDistance && entry.anchor !== null) {
        // Preserve the visible position when a resize changes the travel
        // distance: re-anchor at the same x instead of jumping to the start.
        const timing = {
          velocityPxPerSecond: this.config.velocityPxPerSecond,
          initialPauseMs: this.config.initialPauseMs,
          endPauseMs: this.config.endPauseMs,
        };
        if (previousState === 'end-hold') {
          entry.anchor =
            this.sharedNow() -
            (timing.initialPauseMs + travelDurationMs(entry.distance, timing.velocityPxPerSecond));
        } else if (previousState === 'scrolling') {
          const x = Math.min(previousDistance, entry.lastX);
          entry.anchor =
            this.sharedNow() -
            (timing.initialPauseMs + (x / Math.max(1, timing.velocityPxPerSecond)) * 1_000);
        } else {
          // Waiting: keep the existing phase origin. A live value update or a
          // resize changes the travel distance, not the reading pause.
        }
      } else if (restart || !eligible) {
        entry.anchor = null;
      }
    }
  }

  // ------------------------------------------------------------ interaction

  private setHold(entry: Entry, reason: TickerHoldReason, active: boolean): void {
    if (active === entry.holds.has(reason)) return;
    if (active) {
      if (entry.holds.size === 0) {
        entry.heldElapsed = this.globalPaused
          ? (entry.pausedElapsed ?? 0)
          : entry.anchor === null
            ? 0
            : Math.max(0, this.sharedNow() - entry.anchor);
      }
      entry.holds.add(reason);
    } else {
      entry.holds.delete(reason);
      if (entry.holds.size === 0) {
        if (entry.anchor !== null && entry.heldElapsed !== null) {
          entry.anchor = this.sharedNow() - entry.heldElapsed;
        } else {
          entry.anchor = null;
        }
        entry.heldElapsed = null;
      }
    }
    this.evaluate(entry, this.now());
    this.ensureLoop();
  }

  private resetCycles(): void {
    for (const entry of this.entries.values()) {
      entry.anchor = null;
      this.applyX(entry, 0);
      this.evaluate(entry, this.now());
    }
    this.ensureLoop();
  }

  // ---------------------------------------------------------------- events

  private emitConfig(): void {
    for (const listener of this.configListeners) listener(this.config);
  }

  private emitRuntime(): void {
    const state: TickerRuntimeState = {
      paused: this.globalPaused,
      running: this.frame !== null,
      entries: this.entries.size,
    };
    if (
      state.paused === this.lastRuntime.paused &&
      state.running === this.lastRuntime.running &&
      state.entries === this.lastRuntime.entries
    ) {
      return;
    }
    this.lastRuntime = state;
    for (const listener of this.runtimeListeners) listener(state);
  }

  // ------------------------------------------------------------ cross-window

  private installBroadcast(): void {
    if (!this.useBroadcast || this.win === null) return;
    const win = this.win as Window & { BroadcastChannel?: typeof BroadcastChannel };
    const Channel =
      win.BroadcastChannel ??
      (typeof BroadcastChannel === 'undefined' ? undefined : BroadcastChannel);
    if (typeof Channel !== 'function') return;
    let channel: BroadcastChannel;
    try {
      channel = new Channel(CHANNEL_NAME);
    } catch {
      return;
    }
    this.channel = channel;
    channel.onmessage = (event: MessageEvent<unknown>) => {
      if (!isBroadcastMessage(event.data)) return;
      const message = event.data;
      if (message.type === 'config') {
        if (message.sender === this.windowId) return;
        if (typeof message.updatedAt !== 'number') return;
        this.applyRemoteConfig(normalizeTickerConfig(message.config), message.updatedAt);
        return;
      }
      if (message.type === 'hello') {
        if (message.sender === this.windowId) return;
        if (this.leaderId === this.windowId) {
          this.broadcast({
            type: 'epoch',
            sender: this.windowId,
            epochWallMs: this.epochWallForBroadcast(),
            updatedAt: this.configUpdatedAt,
            config: this.config,
            paused: this.globalPaused,
          });
        }
        return;
      }
      if (message.type === 'pause') {
        if (message.sender === this.windowId || typeof message.paused !== 'boolean') return;
        this.applyPaused(message.paused);
        return;
      }
      // epoch
      if (message.sender === this.windowId) return;
      if (typeof message.epochWallMs !== 'number' || typeof message.updatedAt !== 'number') return;
      // Deterministic leader election by window id: the lexicographically
      // smallest id wins. A leader must not adopt an epoch from a larger id,
      // otherwise two simultaneously starting windows swap epochs endlessly.
      if (this.leaderId === null || message.sender < this.leaderId) {
        this.adoptLeader(
          message.sender,
          message.epochWallMs,
          message.config,
          message.updatedAt,
          message.paused === true,
        );
      }
    };
    this.broadcast({ type: 'hello', sender: this.windowId });
    this.helloTimeout = setTimeout(() => {
      this.helloTimeout = null;
      if (this.leaderId === null) {
        this.leaderId = this.windowId;
        this.broadcast({
          type: 'epoch',
          sender: this.windowId,
          epochWallMs: this.epochWallForBroadcast(),
          updatedAt: this.configUpdatedAt,
          config: this.config,
          paused: this.globalPaused,
        });
      }
    }, 300);
  }

  private epochWallForBroadcast(): number {
    // The epoch is captured once and never recomputed: a moving "epoch" would
    // make every late-joining window start on a different phase reference.
    return this.epochWall;
  }

  private adoptLeader(
    leaderId: string,
    epochWallMs: number,
    config: TickerConfig,
    updatedAt: number,
    paused: boolean,
  ): void {
    this.leaderId = leaderId;
    if (this.helloTimeout !== null) {
      clearTimeout(this.helloTimeout);
      this.helloTimeout = null;
    }
    const age = Math.max(0, Date.now() - epochWallMs);
    const previousEpoch = this.epochPerf;
    this.epochWall = epochWallMs;
    this.epochPerf = this.now() - age;
    const delta = this.epochPerf - previousEpoch;
    // Phase anchors are expressed on the shared clock. Shifting the epoch
    // changes sharedNow by -delta; shifting every anchor by +delta preserves
    // the visible phase while aligning the reference with the leader window.
    for (const entry of this.entries.values()) {
      if (entry.anchor !== null) entry.anchor += delta;
    }
    this.applyRemoteConfig(normalizeTickerConfig(config), updatedAt);
    // Pause is an app-level global control; a newly opened window inherits the
    // leader's current state instead of animating behind a paused shell.
    this.applyPaused(paused);
  }

  private applyRemoteConfig(next: TickerConfig, updatedAt: number): void {
    if (updatedAt <= this.configUpdatedAt || sameConfig(next, this.config)) return;
    this.config = next;
    this.configUpdatedAt = updatedAt;
    this.resetCycles();
    this.emitConfig();
  }

  private broadcast(message: BroadcastMessage): void {
    try {
      this.channel?.postMessage(message);
    } catch {
      // A closed channel must never disrupt ticker rendering.
    }
  }
}

function createBrowserEngine(): TickerEngine {
  return new TickerEngine();
}

/** Shared singleton consumed by every ticker component. */
export const tickerEngine = createBrowserEngine();

/** Diagnostics + embed-host control for WebView2 acceptance and local QA. */
export function installTickerDiagnostics(target: Window | undefined = undefined): () => void {
  const win = target ?? (typeof window === 'undefined' ? null : window);
  if (win === null) return () => {};
  const diagnostics = Object.freeze({
    schema: 1,
    snapshot: () => tickerEngine.snapshot(),
    /** Public module-SDK state; safe to expose to same-origin modules. */
    state: () => tickerEngine.getPublicState(),
    phase: () => tickerEngine.getPhaseReference(),
    /** Embed hosts without the dashboard chrome can drive the same control. */
    setPaused: (paused: boolean) => tickerEngine.setGlobalPaused(paused),
    setConfig: (patch: TickerConfigPatch) => tickerEngine.setConfig(patch),
  });
  (win as unknown as { __NAI_TICKER__?: typeof diagnostics }).__NAI_TICKER__ = diagnostics;
  return () => {
    const holder = win as unknown as { __NAI_TICKER__?: unknown };
    if (holder.__NAI_TICKER__ === diagnostics) delete holder.__NAI_TICKER__;
  };
}

export type { TickerPhase, TickerPhaseState };
