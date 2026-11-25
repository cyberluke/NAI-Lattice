/**
 * Pure ticker phase math. Kept separate from DOM/clock code so the motion
 * contract is testable without a browser: constant spatial velocity, bounded
 * reading pauses and a full end hold at the final character.
 */

export type TickerPhaseState = 'waiting' | 'scrolling' | 'end-hold';

export interface TickerPhase {
  readonly state: TickerPhaseState;
  /** Horizontal displacement to the left, in CSS pixels. */
  readonly x: number;
  /** 0 at the start, 1 when the final character is aligned with the edge. */
  readonly progress: number;
}

export interface PhaseTiming {
  readonly velocityPxPerSecond: number;
  readonly initialPauseMs: number;
  readonly endPauseMs: number;
}

export function travelDurationMs(distancePx: number, velocityPxPerSecond: number): number {
  if (!Number.isFinite(distancePx) || distancePx <= 0) return 0;
  const velocity = Math.max(1, velocityPxPerSecond);
  return (distancePx / velocity) * 1_000;
}

export function tickerCycleMs(distancePx: number, timing: PhaseTiming): number {
  return (
    Math.max(0, timing.initialPauseMs) +
    travelDurationMs(distancePx, timing.velocityPxPerSecond) +
    Math.max(0, timing.endPauseMs)
  );
}

/**
 * Resolves the cycle phase for a distance. Negative/zero distance is static
 * (`waiting` at x=0). `elapsedMs` is never clamped before the modulo: long text
 * must complete its whole travel and end hold before the cycle resets.
 */
export function resolveTickerPhase(
  elapsedMs: number,
  distancePx: number,
  timing: PhaseTiming,
): TickerPhase {
  if (!Number.isFinite(distancePx) || distancePx <= 0) {
    return { state: 'waiting', x: 0, progress: 0 };
  }
  const travel = travelDurationMs(distancePx, timing.velocityPxPerSecond);
  const initial = Math.max(0, timing.initialPauseMs);
  const end = Math.max(0, timing.endPauseMs);
  const cycle = initial + travel + end;
  if (cycle <= 0) return { state: 'waiting', x: 0, progress: 0 };

  const elapsed = Math.max(0, Number.isFinite(elapsedMs) ? elapsedMs : 0) % cycle;
  if (elapsed < initial) return { state: 'waiting', x: 0, progress: 0 };
  if (elapsed < initial + travel) {
    const traveled = ((elapsed - initial) / 1_000) * timing.velocityPxPerSecond;
    const x = Math.min(distancePx, Math.max(0, traveled));
    return { state: 'scrolling', x, progress: distancePx === 0 ? 0 : x / distancePx };
  }
  return { state: 'end-hold', x: distancePx, progress: 1 };
}
