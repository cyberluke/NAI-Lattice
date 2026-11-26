/**
 * InspectExecutionChain intent composition.
 *
 * The intent is a real investigation open, not a toast or synthetic
 * navigation:
 *
 *   canonical trace context -> InvestigationStore trace -> execution-chain panel
 *   -> canonical graph investigation result (ready/catching_up/incomplete/absent)
 *
 * The result is the same object returned to the FDC3 caller, so the panel and
 * the caller cannot disagree about readiness.
 *
 * Lattice trace IDs are resolved only from the Lattice namespaces:
 *   - top-level `trace_id` / `traceId` (LUSI canonical records);
 *   - nested `id.trace_id` / `id.traceId` (`nai.lattice.trace` contexts).
 *
 * `metadata.traceId` is the separate FDC3 workflow trace namespace and is never
 * treated as a Lattice trace ID. All supported Lattice candidates are collected
 * and validated before the investigation is mutated; conflicting or malformed
 * candidates reject the intent instead of silently picking one.
 */

import type { Context } from '../extensions/contracts';
import type { TracesClient } from '../query/traces';
import type { InvestigationStore } from '../state/investigation';
import {
  investigateExecutionChain,
  type ExecutionChainInvestigationResult,
} from './execution-chain';

const MAX_TRACE_ID_LENGTH = 256;

type TraceCandidateField = {
  label: string;
  value: unknown;
};

export type LatticeTraceResolution =
  | { status: 'ok'; traceId: string }
  | { status: 'missing' }
  | { status: 'malformed'; labels: string[] }
  | { status: 'conflict'; traceIds: string[]; labels: string[] };

function candidateFields(context: Context): TraceCandidateField[] {
  const fields: TraceCandidateField[] = [
    { label: 'trace_id', value: context['trace_id'] },
    { label: 'traceId', value: context['traceId'] },
  ];
  const id = context['id'];
  if (id !== null && typeof id === 'object' && !Array.isArray(id)) {
    const nested = id as Record<string, unknown>;
    fields.push(
      { label: 'id.trace_id', value: nested['trace_id'] },
      { label: 'id.traceId', value: nested['traceId'] },
    );
  }
  return fields;
}

function normalizeCandidate(value: unknown): { ok: true; value: string } | { ok: false } | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return { ok: false };
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_TRACE_ID_LENGTH) return { ok: false };
  if (/[\u0000-\u001f\u007f]/.test(trimmed) || /\s/.test(trimmed)) return { ok: false };
  return { ok: true, value: trimmed };
}

/**
 * Pure resolution result. No investigation state is touched here.
 */
export function resolveLatticeTraceId(context: Context): LatticeTraceResolution {
  const byValue = new Map<string, string[]>();
  const malformed: string[] = [];
  for (const field of candidateFields(context)) {
    const normalized = normalizeCandidate(field.value);
    if (normalized === null) continue;
    if (!normalized.ok) {
      malformed.push(field.label);
      continue;
    }
    const labels = byValue.get(normalized.value) ?? [];
    labels.push(field.label);
    byValue.set(normalized.value, labels);
  }

  if (malformed.length > 0) {
    return { status: 'malformed', labels: malformed };
  }
  if (byValue.size === 0) return { status: 'missing' };
  if (byValue.size > 1) {
    return {
      status: 'conflict',
      traceIds: [...byValue.keys()],
      labels: [...byValue.values()].flat(),
    };
  }
  const traceId = byValue.keys().next().value;
  if (typeof traceId !== 'string') return { status: 'missing' };
  return { status: 'ok', traceId };
}

/** Backwards-compatible single-value reader; null means missing/rejected. */
export function readLatticeTraceId(context: Context): string | null {
  const resolution = resolveLatticeTraceId(context);
  return resolution.status === 'ok' ? resolution.traceId : null;
}

export interface ExecutionChainInvestigationDeps {
  investigation: Pick<InvestigationStore, 'setTrace' | 'requestPanel'>;
  traces: TracesClient;
}

export async function openExecutionChainInvestigation(
  context: Context,
  deps: ExecutionChainInvestigationDeps,
): Promise<ExecutionChainInvestigationResult> {
  const resolution = resolveLatticeTraceId(context);
  if (resolution.status === 'missing') {
    throw new Error('ResolveError.MalformedContext: missing Lattice trace id');
  }
  if (resolution.status === 'malformed') {
    throw new Error(
      `ResolveError.MalformedContext: malformed Lattice trace id candidate (${resolution.labels.join(', ')})`,
    );
  }
  if (resolution.status === 'conflict') {
    throw new Error('ResolveError.MalformedContext: conflicting Lattice trace ids');
  }

  // Validation is complete; only now mutate the investigation.
  deps.investigation.setTrace(resolution.traceId);
  deps.investigation.requestPanel('execution-chain');
  const operationId = (context['operationId'] ?? context['operation_id']) as string | undefined;
  const spanId = (context['spanId'] ?? context['span_id']) as string | undefined;
  return investigateExecutionChain(resolution.traceId, deps.traces, {
    operationId: operationId ? String(operationId) : null,
    spanId: spanId ? String(spanId) : null,
  });
}
