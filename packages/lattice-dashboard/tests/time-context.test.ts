import { describe, expect, it } from 'vitest';
import { LatticeInteropHub } from '../src/interop/hub';
import {
  createTimeContextStore,
  fromLocalDateTimeInput,
  toLocalDateTimeInput,
} from '../src/time/context';

const NOW = 1_800_000_000_000;

function memoryStorage(): Pick<Storage, 'getItem' | 'setItem'> {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
}

describe('time context store', () => {
  it('starts live and selects a bounded rolling preset', () => {
    const time = createTimeContextStore({ storage: null, now: () => NOW });
    expect(time.preset.value).toBe('live');
    expect(time.isLive.value).toBe(true);
    expect(time.hasRange.value).toBe(false);
    expect(time.label.value).toBe('LIVE');

    expect(time.selectPreset('15m', NOW)).toBe(true);
    expect(time.preset.value).toBe('15m');
    expect(time.sinceMs.value).toBe(NOW - 15 * 60 * 1000);
    expect(time.untilMs.value).toBe(NOW);
    expect(time.hasRange.value).toBe(true);
    expect(time.label.value).toBe('LAST 15M');
  });

  it('applies a custom range and rejects inverted or oversized windows', () => {
    const time = createTimeContextStore({ storage: null, now: () => NOW });
    expect(time.setRange(NOW - 60 * 60 * 1000, NOW)).toBe(true);
    expect(time.preset.value).toBe('custom');
    expect(time.sinceMs.value).toBe(NOW - 60 * 60 * 1000);
    expect(time.untilMs.value).toBe(NOW);
    expect(time.label.value).toContain('→');

    expect(time.setRange(NOW, NOW - 1)).toBe(false);
    // No arbitrary product-level window cap: a long retained interval is valid.
    expect(time.setRange(NOW - 365 * 24 * 60 * 60 * 1000, NOW)).toBe(true);
    expect(time.preset.value).toBe('custom');
    expect(time.untilMs.value).toBe(NOW);
  });

  it('persists a relative preset and rolls it from the new now on reload', () => {
    const storage = memoryStorage();
    const first = createTimeContextStore({ storage, now: () => NOW });
    expect(first.selectPreset('1h', NOW)).toBe(true);

    const later = NOW + 60_000;
    const second = createTimeContextStore({ storage, now: () => later });
    expect(second.preset.value).toBe('1h');
    expect(second.sinceMs.value).toBe(later - 60 * 60 * 1000);
    expect(second.untilMs.value).toBe(later);
    expect(second.label.value).toBe('LAST 1H');
  });

  it('persists a custom absolute window exactly and restores live after clear', () => {
    const storage = memoryStorage();
    const start = NOW - 2 * 60 * 60 * 1000;
    const end = NOW - 60 * 60 * 1000;
    const first = createTimeContextStore({ storage, now: () => NOW });
    expect(first.setRange(start, end)).toBe(true);

    const second = createTimeContextStore({ storage, now: () => NOW + 10_000 });
    expect(second.preset.value).toBe('custom');
    expect(second.sinceMs.value).toBe(start);
    expect(second.untilMs.value).toBe(end);

    second.clear();
    expect(second.preset.value).toBe('live');
    expect(second.sinceMs.value).toBeNull();
    const third = createTimeContextStore({ storage, now: () => NOW + 20_000 });
    expect(third.preset.value).toBe('live');
  });

  it('drives the interop investigation window and follows external changes', () => {
    const hub = new LatticeInteropHub();
    const time = createTimeContextStore({ hub, storage: null, now: () => NOW });
    expect(hub.getWindow().mode).toBe('live');

    expect(time.selectPreset('4h', NOW)).toBe(true);
    expect(hub.getWindow()).toMatchObject({
      mode: 'fixed',
      sinceMs: NOW - 4 * 60 * 60 * 1000,
      untilMs: NOW,
      preset: '4h',
    });

    hub.setWindow({
      mode: 'fixed',
      sinceMs: NOW - 60 * 60 * 1000,
      untilMs: NOW - 30 * 60 * 1000,
      preset: 'custom',
    });
    expect(time.preset.value).toBe('custom');
    expect(time.sinceMs.value).toBe(NOW - 60 * 60 * 1000);
    expect(time.untilMs.value).toBe(NOW - 30 * 60 * 1000);
  });

  it('round-trips a local datetime-local value', () => {
    const value = toLocalDateTimeInput(NOW);
    expect(value).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
    expect(fromLocalDateTimeInput(value)).toBe(NOW);
    expect(fromLocalDateTimeInput('')).toBeNull();
    expect(fromLocalDateTimeInput('not-a-date')).toBeNull();
  });
});
