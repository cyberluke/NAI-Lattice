import { describe, expect, it } from 'vitest';
import {
  resolveTickerPhase,
  tickerCycleMs,
  travelDurationMs,
  type PhaseTiming,
} from '../src/ticker/phase';

const TIMING: PhaseTiming = {
  velocityPxPerSecond: 24,
  initialPauseMs: 2_000,
  endPauseMs: 2_000,
};

describe('ticker phase math', () => {
  it('uses constant spatial velocity (duration grows with distance)', () => {
    expect(travelDurationMs(24, 24)).toBe(1_000);
    expect(travelDurationMs(240, 24)).toBe(10_000);
    expect(travelDurationMs(0, 24)).toBe(0);
    expect(tickerCycleMs(240, TIMING)).toBe(14_000);
  });

  it('holds the initial reading pause at x=0', () => {
    expect(resolveTickerPhase(0, 240, TIMING)).toEqual({ state: 'waiting', x: 0, progress: 0 });
    expect(resolveTickerPhase(1_999, 240, TIMING).state).toBe('waiting');
    expect(resolveTickerPhase(2_000, 240, TIMING)).toEqual({
      state: 'scrolling',
      x: 0,
      progress: 0,
    });
  });

  it('reveals the final characters only at the end of travel', () => {
    const mid = resolveTickerPhase(2_000 + 5_000, 240, TIMING);
    expect(mid.state).toBe('scrolling');
    expect(mid.x).toBeCloseTo(120, 5);
    expect(mid.progress).toBeCloseTo(0.5, 5);

    const end = resolveTickerPhase(2_000 + 10_000, 240, TIMING);
    expect(end).toEqual({ state: 'end-hold', x: 240, progress: 1 });
    expect(resolveTickerPhase(2_000 + 10_000 + 1_999, 240, TIMING).state).toBe('end-hold');
  });

  it('resets only after the full end hold, never before the tail was visible', () => {
    const cycle = tickerCycleMs(240, TIMING);
    expect(resolveTickerPhase(cycle - 1, 240, TIMING)).toEqual({
      state: 'end-hold',
      x: 240,
      progress: 1,
    });
    expect(resolveTickerPhase(cycle, 240, TIMING)).toEqual({
      state: 'waiting',
      x: 0,
      progress: 0,
    });
    // A very long text still gets its full travel window.
    const longDistance = 24_000;
    const longTravel = travelDurationMs(longDistance, TIMING.velocityPxPerSecond);
    expect(longTravel).toBe(1_000_000);
    expect(resolveTickerPhase(2_000 + longTravel - 1, longDistance, TIMING).state).toBe(
      'scrolling',
    );
    expect(resolveTickerPhase(2_000 + longTravel, longDistance, TIMING).state).toBe('end-hold');
  });

  it('is static for zero distance and finite for hostile inputs', () => {
    expect(resolveTickerPhase(999, 0, TIMING)).toEqual({ state: 'waiting', x: 0, progress: 0 });
    expect(resolveTickerPhase(Number.NaN, 10, TIMING).state).toBe('waiting');
    expect(resolveTickerPhase(-5, 10, TIMING).state).toBe('waiting');
  });
});
