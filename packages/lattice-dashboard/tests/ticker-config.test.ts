import { describe, expect, it } from 'vitest';
import {
  TICKER_CATEGORIES,
  TICKER_DEFAULTS,
  TICKER_LIMITS,
  TICKER_STORAGE_KEY,
  loadTickerConfig,
  normalizeTickerConfig,
  reducedMotionActive,
  saveTickerConfig,
  type TickerStorageLike,
} from '../src/ticker/config';

function memoryStorage(initial: Record<string, string> = {}): TickerStorageLike & {
  readonly values: Map<string, string>;
} {
  const values = new Map(Object.entries(initial));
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

describe('ticker config', () => {
  it('defaults match the addendum and enable every known category', () => {
    expect(TICKER_DEFAULTS).toMatchObject({
      enabled: true,
      velocityPxPerSecond: 24,
      initialPauseMs: 2_000,
      endPauseMs: 2_000,
      resetIntervalMs: 500,
      minOverflowPx: 8,
      mode: 'continuous',
      reducedMotion: 'system',
    });
    for (const category of TICKER_CATEGORIES) {
      expect(TICKER_DEFAULTS.categories[category.id]).toBe(true);
    }
  });

  it('normalizes a partial payload and keeps unknown future categories enabled', () => {
    const config = normalizeTickerConfig({
      enabled: false,
      velocityPxPerSecond: 999,
      initialPauseMs: -5,
      mode: 'nonsense',
      reducedMotion: 'sometimes',
      categories: { trace: false, notAFutureCategory: false },
    });
    expect(config.enabled).toBe(false);
    expect(config.velocityPxPerSecond).toBe(TICKER_LIMITS.velocityPxPerSecond.max);
    expect(config.initialPauseMs).toBe(TICKER_LIMITS.initialPauseMs.min);
    expect(config.mode).toBe('continuous');
    expect(config.reducedMotion).toBe('system');
    expect(config.categories.trace).toBe(false);
    // A category absent from the payload inherits enabled.
    expect(config.categories.span).toBe(true);
  });

  it('loads corrupt or missing storage as defaults, never a crash', () => {
    expect(loadTickerConfig(null)).toEqual(TICKER_DEFAULTS);
    expect(loadTickerConfig(memoryStorage())).toEqual(TICKER_DEFAULTS);
    expect(loadTickerConfig(memoryStorage({ [TICKER_STORAGE_KEY]: '{not json' }))).toEqual(
      TICKER_DEFAULTS,
    );
  });

  it('round-trips a persisted config', () => {
    const storage = memoryStorage();
    const config = normalizeTickerConfig({
      enabled: true,
      velocityPxPerSecond: 42,
      mode: 'interaction',
      categories: { path: false },
    });
    expect(saveTickerConfig(config, storage)).toBe(true);
    expect(storage.getItem(TICKER_STORAGE_KEY)).toContain('"velocityPxPerSecond":42');
    expect(loadTickerConfig(storage)).toEqual(config);
    expect(loadTickerConfig(storage).categories.path).toBe(false);
    expect(loadTickerConfig(storage).categories.component).toBe(true);
  });

  it('resolves reduced motion precedence: on > off > system', () => {
    const base = normalizeTickerConfig(null);
    expect(reducedMotionActive({ ...base, reducedMotion: 'on' }, false)).toBe(true);
    expect(reducedMotionActive({ ...base, reducedMotion: 'off' }, true)).toBe(false);
    expect(reducedMotionActive({ ...base, reducedMotion: 'system' }, true)).toBe(true);
    expect(reducedMotionActive({ ...base, reducedMotion: 'system' }, false)).toBe(false);
  });
});
