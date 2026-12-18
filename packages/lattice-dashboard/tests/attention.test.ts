import { describe, expect, it } from 'vitest';
import { parseAttention, parseSummary } from '../src/telemetry/summary';

const CRITICAL_ATTENTION = {
  schema: 1,
  level: 'critical',
  headline: 'Storage over budget',
  counts: { critical: 1, warning: 0, notice: 0 },
  generatedAt: 1_764_000_000_000,
  findings: [
    {
      id: 'storage.pressure',
      severity: 'critical',
      source: 'storage',
      title: 'Storage over budget',
      detail:
        '1.27 GiB used against the 512 MiB headroom budget (253%); the volume has 5.67 GiB free, below the 20.00 GiB reserve, so the budget is clamped to the 512 MiB floor; no prune audit record exists.',
      panel: 'storage',
      sinceUnixMs: 1_764_000_000_000,
      observedAtUnixMs: 1_764_000_060_000,
      evidence: {
        pressure: 'critical',
        usedBytes: 1_360_496_307,
        budgetBytes: 536_870_912,
        freeBytes: 6_092_337_152,
        reserveBytes: 21_474_836_480,
      },
    },
  ],
};

function payload(attention: unknown): Record<string, unknown> {
  return {
    schema: 1,
    generatedAt: 1_764_000_000_000,
    window: 10,
    levels: { info: 10 },
    errors: 0,
    components: { test: 10 },
    distinctTraceIds: 1,
    stream: null,
    health: null,
    version: null,
    features: [],
    attention,
  };
}

describe('summary.attention shaping', () => {
  it('keeps the canonical finding, severity and owner panel', () => {
    const attention = parseSummary(payload(CRITICAL_ATTENTION)).attention;
    expect(attention).not.toBeNull();
    expect(attention?.level).toBe('critical');
    expect(attention?.headline).toBe('Storage over budget');
    expect(attention?.counts).toEqual({ critical: 1, warning: 0, notice: 0 });
    expect(attention?.findings).toHaveLength(1);
    const finding = attention?.findings[0];
    expect(finding?.severity).toBe('critical');
    expect(finding?.panel).toBe('storage');
    expect(finding?.sinceUnixMs).toBe(1_764_000_000_000);
    expect(finding?.evidence?.['budgetBytes']).toBe(536_870_912);
  });

  it('is null on a host that predates the additive block', () => {
    expect(parseSummary(payload(undefined)).attention).toBeNull();
  });

  it('drops malformed findings and never invents a severity', () => {
    const attention = parseAttention({
      level: 'not-a-level',
      counts: { critical: 'one' },
      findings: [
        { id: 'broken', severity: 'apocalyptic', title: 'Nope' },
        { id: 'health.state', severity: 'warning', title: 'Fabric health degraded', panel: 'health' },
      ],
    });
    expect(attention?.level).toBe('unknown');
    expect(attention?.counts.critical).toBe(0);
    expect(attention?.findings).toHaveLength(1);
    expect(attention?.findings[0]?.id).toBe('health.state');
  });
});
