/**
 * InspectExecutionChain investigation result.
 *
 * The intent must not resolve to a toast or a mock navigation. It resolves into
 * the real Execution Chain panel and returns a handle that states whether the
 * durable projection is ready, still catching up, missing this trace, or
 * merely incomplete. Absence of a trace is not the same condition as an
 * incomplete/catching-up durable projection.
 */

import type {
  TraceGraph,
  TraceGraphCoverage,
  TraceGraphResult,
  TracesClient,
} from '../query/traces';

export const EXECUTION_CHAIN_RESULT_SCHEMA = 'nai.lattice.executionChain.investigation.v1';

export type ExecutionChainInvestigationStatus =
  | 'ready'
  | 'catching_up'
  | 'incomplete'
  | 'absent'
  | 'unavailable';

export interface ExecutionChainInvestigationOpts {
  operationId?: string | null;
  spanId?: string | null;
}

export interface ExecutionChainInvestigationResult {
  schema: typeof EXECUTION_CHAIN_RESULT_SCHEMA;
  traceId: string;
  operationId: string | null;
  spanId: string | null;
  handle: string;
  url: string;
  status: ExecutionChainInvestigationStatus;
  panel: 'execution-chain';
  graphSchema: number | null;
  nodeCount: number;
  edgeCount: number;
  coverage: TraceGraphCoverage | null;
  projectionState: string | null;
  relationshipSource: string | null;
  detail: string;
  generatedAt: number;
}

const CATCHING_UP_STATES = new Set(['BUILDING', 'CATCHING_UP', 'REBUILDING']);

function result(
  traceId: string,
  status: ExecutionChainInvestigationStatus,
  detail: string,
  graph: TraceGraph | null = null,
  opts?: ExecutionChainInvestigationOpts,
): ExecutionChainInvestigationResult {
  return {
    schema: EXECUTION_CHAIN_RESULT_SCHEMA,
    traceId,
    operationId: opts?.operationId ?? null,
    spanId: opts?.spanId ?? null,
    handle: `trace:${traceId}`,
    url: `/lattice/api/v2/traces/${encodeURIComponent(traceId)}/graph`,
    status,
    panel: 'execution-chain',
    graphSchema: graph?.schema ?? null,
    nodeCount: graph?.nodes.length ?? 0,
    edgeCount: graph?.edges.length ?? 0,
    coverage: graph?.coverage ?? null,
    projectionState: graph?.projection?.state ?? null,
    relationshipSource: graph?.relationshipSource ?? null,
    detail,
    generatedAt: Date.now(),
  };
}

async function traceExists(traces: TracesClient, traceId: string): Promise<boolean | null> {
  try {
    const response = await traces.fetchTrace(traceId);
    return response.traces.some((trace) => trace.traceId === traceId);
  } catch {
    return null;
  }
}

export async function investigateExecutionChain(
  traceId: string,
  traces: TracesClient,
  opts?: ExecutionChainInvestigationOpts,
): Promise<ExecutionChainInvestigationResult> {
  const id = traceId.trim();
  if (id.length === 0) return result(traceId, 'absent', 'trace id is empty', null, opts);

  let graphResult: TraceGraphResult;
  try {
    graphResult = await traces.fetchGraph(id);
  } catch (error) {
    return result(
      id,
      'unavailable',
      error instanceof Error ? error.message : 'execution graph request failed',
      null,
      opts,
    );
  }

  if (graphResult.status !== 'ok') {
    const exists = await traceExists(traces, id);
    if (exists === true) {
      return result(
        id,
        'incomplete',
        `trace exists but the execution graph is unavailable (HTTP ${graphResult.httpStatus}); the durable projection may not be exposed by this host`,
        null,
        opts,
      );
    }
    if (exists === false) {
      return result(
        id,
        'unavailable',
        `the graph endpoint returned HTTP ${graphResult.httpStatus} and the bounded trace summary did not find the trace; absence is not proven`,
        null,
        opts,
      );
    }
    return result(id, 'unavailable', 'trace existence could not be determined', null, opts);
  }

  const graph = graphResult.graph;
  const projectionState = graph.projection?.state?.toUpperCase() ?? null;
  // `bounded_ledger_scan` describes where the graph came from, not the
  // projection lifecycle. A READY projection with a legacy graph is settled;
  // treating the scan source as "catching up" would hide that truth and send
  // the caller to the absent branch when the trace has only point events.
  const catchingUp =
    projectionState !== null && CATCHING_UP_STATES.has(projectionState);

  // A settled legacy trace carries point events but no explicit spans. The
  // intent must say so instead of presenting an empty graph as if it were the
  // execution chain. While the projection is still catching up, the read is not
  // final and the catching-up path below stays truthful.
  if (!catchingUp && graph.coverage === 'legacy') {
    return result(
      id,
      'unavailable',
      'the trace exists as legacy point events only; an explicit causal execution chain is unavailable',
      graph,
      opts,
    );
  }

  if (graph.nodes.length > 0) {
    if (catchingUp) {
      return result(
        id,
        'catching_up',
        'the execution graph is available from the bounded ledger scan while the durable projection catches up',
        graph,
        opts,
      );
    }
    if (graph.coverage === 'partial' || graph.coverage === 'unknown') {
      return result(
        id,
        'incomplete',
        `the execution graph was returned with ${graph.coverage} coverage`,
        graph,
        opts,
      );
    }
    return result(id, 'ready', 'the execution graph is ready', graph, opts);
  }

  // Point events prove the trace exists even when the summary trace endpoint
  // cannot reach it (the deep-link filter is bounded). Do not report `absent`
  // for a trace whose graph already carries evidence.
  if (graph.events.length > 0) {
    return result(
      id,
      catchingUp ? 'catching_up' : 'incomplete',
      catchingUp
        ? 'the durable projection is catching up and has produced point events but no span nodes for this trace yet'
        : 'the trace has point events but no explicit execution spans; the graph is incomplete',
      graph,
      opts,
    );
  }

  if (graph.truncated) {
    return result(
      id,
      'unavailable',
      'the bounded graph read did not find the trace; absence is not proven',
      graph,
      opts,
    );
  }

  const exists = await traceExists(traces, id);
  if (exists === true) {
    return result(
      id,
      'incomplete',
      catchingUp
        ? 'the durable projection is catching up and has not produced span nodes for this trace yet'
        : 'the trace exists but produced no explicit execution spans; the graph is incomplete',
      graph,
      opts,
    );
  }
  if (exists === false) {
    return result(
      id,
      'absent',
      'the requested trace does not exist in the retained ledger',
      graph,
      opts,
    );
  }
  return result(id, 'unavailable', 'trace existence could not be determined', null, opts);
}
