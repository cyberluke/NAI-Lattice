/**
 * Public, JSON-safe ticker contract for the module SDK.
 *
 * Same-origin modules (`window.naiLattice`) and sandboxed extension iframes
 * receive this state through their respective trusted bridges. The phase
 * reference is a wall-clock mapping of the host's shared monotonic epoch, so a
 * module never assumes that its own `performance.now()` origin matches the
 * host's.
 */

import type { TickerCategoryId, TickerConfig, TickerMode, TickerReducedMotion } from './config';

export interface TickerPublicConfig {
  readonly enabled: boolean;
  readonly velocityPxPerSecond: number;
  readonly initialPauseMs: number;
  readonly endPauseMs: number;
  readonly resetIntervalMs: number;
  readonly minOverflowPx: number;
  readonly mode: TickerMode;
  readonly reducedMotion: TickerReducedMotion;
  readonly categories: Readonly<Record<TickerCategoryId, boolean>>;
}

export interface TickerPhaseReference {
  readonly schema: 1;
  /**
   * UTC wall-clock time (ms) of the shared phase origin. Every ticker phase is
   * anchored relative to this; `Date.now() - epochWallMs` is the shared age.
   */
  readonly epochWallMs: number;
  /** Shared age at the moment this reference was sampled. */
  readonly sharedNowMs: number;
  /** Phase origins are snapped to this grid (currently 250 ms). */
  readonly quantumMs: number;
  readonly velocityPxPerSecond: number;
}

export interface TickerPublicState {
  readonly schema: 1;
  readonly config: TickerPublicConfig;
  readonly paused: boolean;
  readonly reducedMotion: boolean;
  readonly phase: TickerPhaseReference;
}

/** Narrow host surface implemented by `TickerEngine` and test doubles. */
export interface TickerPublicHost {
  getPublicState(): TickerPublicState;
  subscribeState(listener: (state: TickerPublicState) => void): () => void;
  isGlobalPaused(): boolean;
  setGlobalPaused(paused: boolean): void;
}

export function toPublicConfig(config: TickerConfig): TickerPublicConfig {
  return {
    enabled: config.enabled,
    velocityPxPerSecond: config.velocityPxPerSecond,
    initialPauseMs: config.initialPauseMs,
    endPauseMs: config.endPauseMs,
    resetIntervalMs: config.resetIntervalMs,
    minOverflowPx: config.minOverflowPx,
    mode: config.mode,
    reducedMotion: config.reducedMotion,
    categories: { ...config.categories },
  };
}

/** Convenience for a module that mirrors host timing without performance.now. */
export function tickerPhaseAgeMs(state: TickerPublicState, nowMs = Date.now()): number {
  return Math.max(0, nowMs - state.phase.epochWallMs);
}
