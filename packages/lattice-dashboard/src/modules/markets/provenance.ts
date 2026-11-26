import type { MarketDataMeta, MarketProvenance } from '../../markets/provider';

export const PROVENANCE_LABELS: Record<MarketProvenance, string> = {
  live: 'LIVE',
  delayed: 'DELAYED',
  cached: 'CACHED',
  demo: 'DEMO',
  unavailable: 'UNAVAILABLE',
};

export function provenanceLabel(meta: MarketDataMeta | null | undefined): string {
  return meta === null || meta === undefined ? 'NO DATA' : PROVENANCE_LABELS[meta.provenance];
}

export function provenanceClass(meta: MarketDataMeta | null | undefined): string {
  const provenance = meta?.provenance ?? 'unavailable';
  return `prov-badge prov--${provenance}`;
}

export function formatAsOf(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString();
  }
}

export function formatPrice(value: number | null | undefined, currency = 'USD'): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  try {
    return new Intl.NumberFormat(undefined, {
      style: 'currency',
      currency,
      maximumFractionDigits: 2,
    }).format(value);
  } catch {
    return value.toFixed(2);
  }
}

export function formatDelta(value: number | null | undefined, pct: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const sign = value > 0 ? '+' : '';
  const pctText =
    pct === null || pct === undefined || !Number.isFinite(pct) ? '' : ` (${sign}${pct.toFixed(2)}%)`;
  return `${sign}${value.toFixed(2)}${pctText}`;
}

export function formatCompact(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  try {
    return new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 2 }).format(value);
  } catch {
    return String(value);
  }
}
