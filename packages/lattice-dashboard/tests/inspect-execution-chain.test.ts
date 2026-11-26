import { describe, expect, it, vi } from 'vitest';
import type { Context } from '../src/extensions/contracts';
import {
  openExecutionChainInvestigation,
  readLatticeTraceId,
  resolveLatticeTraceId,
} from '../src/interop/inspect-execution-chain';
import type { TraceGraph, TracesClient } from '../src/query/traces';
import { InvestigationStore } from '../src/state/investigation';

const GRAPH: TraceGraph = {
  schema: 2,
  traceId: 'trace-lusi-1',
  coverage: 'explicit',
  coverageDetail: null,
  generatedAt: 1_100,
  nodes: [
    {
      id: 'trace:trace-lusi-1',
      kind: 'trace',
      traceId: 'trace-lusi-1',
      spanId: null,
      parentSpanId: null,
      component: 'lusi',
      instanceId: null,
      operation: 'trace-lusi-1',
      spanKind: null,
      status: 'ok',
      startTs: 1_000,
      startOffsetMs: 0,
      durationMs: 100,
      reason: null,
      evidenceSeqs: [],
    },
  ],
  edges: [],
  events: [],
  diagnostics: [],
  projection: {
    state: 'READY',
    appliedSequence: 10,
    indexedEvents: 10,
    nodeCount: 1,
    edgeCount: 0,
    lastError: null,
  },
  relationshipSource: 'durable_projection',
};

function traces(options: {
  graph?: TraceGraph;
  unavailable?: boolean;
  traceFound?: boolean;
  throwGraph?: boolean;
} = {}): TracesClient {
  return {
    fetchGraph: vi.fn(async () => {
      if (options.throwGraph === true) throw new Error('graph endpoint down');
      return options.unavailable === true
        ? { status: 'unavailable' as const, httpStatus: 404, reason: 'no graph' }
        : { status: 'ok' as const, graph: options.graph ?? GRAPH };
    }),
    fetchTrace: vi.fn(async () => ({
      schema: 1,
      window: null,
      traces:
        options.traceFound === false
          ? []
          : [
              {
                traceId: 'trace-lusi-1',
                firstTs: 1_000,
                lastTs: 1_100,
                durationMs: 100,
                state: 'closed',
                terminal: 'completed',
                ok: true,
                spans: [],
              },
            ],
      generatedAt: 1_100,
    })),
  } as unknown as TracesClient;
}

function spyTraces(): { client: TracesClient; fetchGraph: ReturnType<typeof vi.fn> } {
  const fetchGraph = vi.fn(async () => ({ status: 'ok' as const, graph: GRAPH }));
  const fetchTrace = vi.fn(async () => ({
    schema: 1,
    window: null,
    traces: [
      {
        traceId: 'trace-lusi-1',
        firstTs: 1_000,
        lastTs: 1_100,
        durationMs: 100,
        state: 'closed',
        terminal: 'completed',
        ok: true,
        spans: [],
      },
    ],
    generatedAt: 1_100,
  }));
  return {
    client: { fetchGraph, fetchTrace } as unknown as TracesClient,
    fetchGraph,
  };
}

describe('InspectExecutionChain composition', () => {
  it('accepts canonical LUSI trace contexts in the supported Lattice shapes', () => {
    expect(
      readLatticeTraceId({ type: 'nai.lusi.inference', trace_id: 'trace-lusi-1' } as Context),
    ).toBe('trace-lusi-1');
    expect(
      readLatticeTraceId({
        type: 'nai.lattice.trace',
        id: { traceId: 'trace-lusi-2' },
      } as Context),
    ).toBe('trace-lusi-2');
    expect(readLatticeTraceId({ type: 'fdc3.instrument' } as Context)).toBeNull();
    // `metadata.traceId` is the separate FDC3 namespace, not a Lattice source.
    expect(
      readLatticeTraceId({
        type: 'nai.lattice.trace',
        metadata: { traceId: 'fdc3-trace-1' },
      } as Context),
    ).toBeNull();
  });

  it('rejects conflicting Lattice trace IDs before mutating the investigation', async () => {
    const investigation = new InvestigationStore();
    const { client, fetchGraph } = spyTraces();
    await expect(
      openExecutionChainInvestigation(
        {
          type: 'nai.lattice.trace',
          trace_id: 'trace-a',
          id: { trace_id: 'trace-b' },
        } as Context,
        { investigation, traces: client },
      ),
    ).rejects.toThrow('conflicting Lattice trace ids');
    expect(investigation.trace.value).toBe('');
    expect(investigation.panelRequest.value).toBeNull();
    expect(fetchGraph).not.toHaveBeenCalled();
  });

  it('rejects malformed Lattice trace candidates before mutating the investigation', async () => {
    const investigation = new InvestigationStore();
    const { client, fetchGraph } = spyTraces();
    await expect(
      openExecutionChainInvestigation(
        {
          type: 'nai.lattice.trace',
          trace_id: 42,
          id: { trace_id: 'trace-valid' },
        } as Context,
        { investigation, traces: client },
      ),
    ).rejects.toThrow('malformed Lattice trace id candidate');
    expect(investigation.trace.value).toBe('');
    expect(investigation.panelRequest.value).toBeNull();
    expect(fetchGraph).not.toHaveBeenCalled();
  });

  it('accepts duplicate representations of the same Lattice ID and ignores FDC3 metadata', async () => {
    const investigation = new InvestigationStore();
    const { client, fetchGraph } = spyTraces();
    const result = await openExecutionChainInvestigation(
      {
        type: 'nai.lattice.trace',
        trace_id: 'trace-same',
        id: { traceId: 'trace-same' },
        metadata: { traceId: 'fdc3-trace-separate' },
      } as Context,
      { investigation, traces: client },
    );
    expect(result.traceId).toBe('trace-same');
    expect(investigation.trace.value).toBe('trace-same');
    expect(fetchGraph).toHaveBeenCalledTimes(1);
  });

  it('reports missing when only the FDC3 trace namespace is present', () => {
    expect(
      resolveLatticeTraceId({
        type: 'nai.lattice.trace',
        metadata: { traceId: 'fdc3-trace-1' },
      } as Context),
    ).toEqual({ status: 'missing' });
  });

  it('opens the persistent execution-chain panel and returns the ready result', async () => {
    const investigation = new InvestigationStore();
    const result = await openExecutionChainInvestigation(
      { type: 'nai.lusi.inference', trace_id: 'trace-lusi-1' } as Context,
      { investigation, traces: traces() },
    );

    expect(investigation.trace.value).toBe('trace-lusi-1');
    expect(investigation.panelRequest.value?.panel).toBe('execution-chain');
    expect(investigation.panelRequest.value?.nonce).toBe(1);
    expect(result.status).toBe('ready');
    expect(result.traceId).toBe('trace-lusi-1');
    expect(result.nodeCount).toBe(1);
    expect(result.projectionState).toBe('READY');
  });

  it('preserves catching_up, incomplete and absent distinctions', async () => {
    const catchingUp = await openExecutionChainInvestigation(
      { type: 'nai.lattice.trace', trace_id: 'trace-lusi-1' } as Context,
      {
        investigation: new InvestigationStore(),
        traces: traces({
          graph: {
            ...GRAPH,
            projection: { ...GRAPH.projection!, state: 'CATCHING_UP' },
          },
        }),
      },
    );
    expect(catchingUp.status).toBe('catching_up');

    const incomplete = await openExecutionChainInvestigation(
      { type: 'nai.lattice.trace', trace_id: 'trace-lusi-1' } as Context,
      {
        investigation: new InvestigationStore(),
        traces: traces({ graph: { ...GRAPH, coverage: 'partial' } }),
      },
    );
    expect(incomplete.status).toBe('incomplete');

    const absent = await openExecutionChainInvestigation(
      { type: 'nai.lattice.trace', trace_id: 'trace-lusi-1' } as Context,
      {
        investigation: new InvestigationStore(),
        traces: traces({ unavailable: true, traceFound: false }),
      },
    );
    expect(absent.status).toBe('absent');

    const unavailable = await openExecutionChainInvestigation(
      { type: 'nai.lattice.trace', trace_id: 'trace-lusi-1' } as Context,
      {
        investigation: new InvestigationStore(),
        traces: traces({ throwGraph: true }),
      },
    );
    expect(unavailable.status).toBe('unavailable');
  });

  it('rejects a malformed context without changing the investigation', async () => {
    const investigation = new InvestigationStore();
    const { client, fetchGraph } = spyTraces();
    await expect(
      openExecutionChainInvestigation(
        { type: 'fdc3.instrument', id: { ticker: 'AAPL' } } as Context,
        { investigation, traces: client },
      ),
    ).rejects.toThrow('missing Lattice trace id');
    expect(investigation.trace.value).toBe('');
    expect(investigation.panelRequest.value).toBeNull();
    expect(fetchGraph).not.toHaveBeenCalled();
  });
});
