/**
 * Builds the permission-scoped context snapshot exposed to N-Pilot.
 *
 * The snapshot is intentionally small: selected instrument, Lattice app ids,
 * time window, FDC3/Lattice trace ids and provider provenance. It never copies
 * telemetry records, arbitrary context payloads, user identity or credentials.
 */

import { LATTICE_CONTEXTS, type ContextMetadata } from '../extensions/contracts';
import type { LatticeInteropHub } from '../interop/hub';
import { readLatticeTraceId } from '../interop/metadata';
import type { MarketDataMeta } from '../markets/provider';
import type { NpilotContextSnapshot, NpilotTimeRangeSnapshot } from './bridge';

export const NPILOT_APP_IDS = [
  'nai.lattice.markets-watchlist',
  'nai.lattice.markets-chart',
  'nai.lattice.markets-company',
  'nai.lattice.markets-news',
  'nai.lattice.markets-research',
] as const;

export interface NpilotSnapshotState {
  selected: string;
  selectedName: string | null;
  selectionMeta: ContextMetadata | null;
  providerMeta: MarketDataMeta | null;
  hub: LatticeInteropHub;
  /** Optional reactive window snapshot; otherwise read from the hub on demand. */
  timeRange?: NpilotTimeRangeSnapshot;
}

export function buildNpilotContextSnapshot(state: NpilotSnapshotState): NpilotContextSnapshot {
  const range = state.timeRange ?? state.hub.getWindow();
  const latticeTraceId = readLatticeTraceId(
    state.hub.getCurrentContext(LATTICE_CONTEXTS.trace),
  );
  const meta = state.providerMeta;
  return {
    schema: 'nai.npilot.context.v1',
    selectedAt: new Date().toISOString(),
    instrument:
      state.selected.length > 0
        ? { symbol: state.selected, name: state.selectedName }
        : null,
    appIds: [...NPILOT_APP_IDS],
    fdc3TraceId: state.selectionMeta?.traceId ?? null,
    latticeTraceId,
    timeRange: {
      mode: range.mode,
      sinceMs: range.sinceMs,
      untilMs: range.untilMs,
      preset: range.preset,
    },
    provider:
      meta === null
        ? null
        : { id: meta.provider, provenance: meta.provenance, asOfMs: meta.asOfMs },
  };
}
