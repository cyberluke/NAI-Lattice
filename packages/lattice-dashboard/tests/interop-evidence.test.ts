import { afterEach, describe, expect, it } from 'vitest';
import { InteropJournal } from '../src/interop/journal';
import {
  INTEROP_EVIDENCE_SCHEMA,
  InteropEvidencePublisher,
  toEvidenceEnvelope,
  type InteropEvidencePublisherOptions,
} from '../src/interop/evidence-publisher';

const SECRET_CUSTOM = 'SECRET-CUSTOM-VALUE-do-not-publish';
const SECRET_SIGNATURE = 'SECRET-SIGNATURE-BYTES';

function context() {
  return {
    type: 'fdc3.instrument',
    name: 'Apple Inc.',
    id: { ticker: 'AAPL' },
  };
}

function record(journal: InteropJournal, ticker = 'AAPL') {
  return journal.record({
    kind: 'context.broadcast',
    direction: 'outbound',
    channel: 'fdc3.channel.nai-lattice',
    source: { appId: 'nai.lattice.markets-chart', instanceId: 'chart-1' },
    destination: { appId: 'fdc3-workbench', instanceId: 'workbench-1' },
    context: { ...context(), id: { ticker } },
    metadata: {
      source: { appId: 'nai.lattice.markets-chart', instanceId: 'chart-1' },
      timestamp: '2026-11-26T05:00:00.000Z',
      traceId: 'fdc3-trace-1',
      signature: { protected: 'header', signature: SECRET_SIGNATURE },
      antiReplay: { iat: 1_764_000_000, exp: 1_764_000_600, jti: 'jti-1' },
      custom: { note: SECRET_CUSTOM },
    },
    latticeTraceId: 'lattice-trace-1',
    now: new Date('2026-11-26T05:00:00.000Z'),
  });
}

interface FetchCall {
  url: string;
  init: RequestInit;
}

function okFetch(calls: FetchCall[]): typeof fetch {
  return (async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return { ok: true, status: 200 } as Response;
  }) as typeof fetch;
}

function failingThenOkFetch(calls: FetchCall[]): typeof fetch {
  let fail = true;
  return (async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    if (fail) {
      fail = false;
      return { ok: false, status: 503 } as Response;
    }
    return { ok: true, status: 200 } as Response;
  }) as typeof fetch;
}

function publisher(options: InteropEvidencePublisherOptions): InteropEvidencePublisher {
  return new InteropEvidencePublisher({
    // Long interval: the tests drive flush() explicitly.
    flushIntervalMs: 60_000,
    ...options,
  });
}

function payload(call: FetchCall): { schema: string; events: Array<Record<string, unknown>> } {
  return JSON.parse(String(call.init.body));
}

const active: InteropEvidencePublisher[] = [];

afterEach(() => {
  while (active.length > 0) active.pop()?.dispose();
});

describe('interop evidence envelopes', () => {
  it('publishes redacted metadata and keeps FDC3 and Lattice trace ids separate', () => {
    const journal = new InteropJournal();
    const entry = record(journal);
    const envelope = toEvidenceEnvelope(entry);

    expect(envelope.kind).toBe('context.broadcast');
    expect(envelope.source).toEqual({ appId: 'nai.lattice.markets-chart', instanceId: 'chart-1' });
    expect(envelope.fdc3TraceId).toBe('fdc3-trace-1');
    expect(envelope.latticeTraceId).toBe('lattice-trace-1');
    expect(envelope.metadata).toEqual({
      hasSignature: true,
      hasAntiReplay: true,
      hasCustom: true,
      customBytes: JSON.stringify({ note: SECRET_CUSTOM }).length,
    });

    const serialized = JSON.stringify(envelope);
    expect(serialized).not.toContain(SECRET_CUSTOM);
    expect(serialized).not.toContain(SECRET_SIGNATURE);
    expect(serialized).not.toContain('"custom"');
  });

  it('queues journal records without posting synchronously', () => {
    const journal = new InteropJournal();
    const calls: FetchCall[] = [];
    const evidence = publisher({ journal, fetchImpl: okFetch(calls) });
    active.push(evidence);

    record(journal);
    expect(calls).toHaveLength(0);
    expect(evidence.status.value.pending).toBe(1);
  });
});

describe('interop evidence delivery', () => {
  it('flushes a bounded batch to the canonical host endpoint', async () => {
    const journal = new InteropJournal();
    const calls: FetchCall[] = [];
    const evidence = publisher({ journal, fetchImpl: okFetch(calls), batchSize: 2 });
    active.push(evidence);

    record(journal, 'AAPL');
    record(journal, 'MSFT');
    record(journal, 'NVDA');

    await evidence.flush();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('/lattice/api/interop/evidence');
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.credentials).toBe('same-origin');
    const first = payload(calls[0]);
    expect(first.schema).toBe(INTEROP_EVIDENCE_SCHEMA);
    expect(first.events).toHaveLength(2);
    expect(evidence.status.value.pending).toBe(1);
    expect(evidence.status.value.delivered).toBe(2);

    await evidence.flush();
    expect(calls).toHaveLength(2);
    expect(payload(calls[1]).events).toHaveLength(1);
    expect(evidence.status.value.pending).toBe(0);
    expect(evidence.status.value.delivered).toBe(3);
  });

  it('requeues a failed batch in order and delivers it on retry', async () => {
    const journal = new InteropJournal();
    const calls: FetchCall[] = [];
    const evidence = publisher({
      journal,
      fetchImpl: failingThenOkFetch(calls),
      batchSize: 2,
      maxAttempts: 2,
    });
    active.push(evidence);

    record(journal, 'AAPL');
    record(journal, 'MSFT');

    await evidence.flush();
    expect(calls).toHaveLength(1);
    expect(evidence.status.value.pending).toBe(2);
    expect(evidence.status.value.dropped).toBe(0);
    expect(evidence.status.value.lastError).toBe('HTTP 503');

    await evidence.flush();
    expect(calls).toHaveLength(2);
    expect(evidence.status.value.pending).toBe(0);
    expect(evidence.status.value.delivered).toBe(2);
    expect(evidence.status.value.dropped).toBe(0);

    const events = payload(calls[1]).events;
    expect(events.map((event) => (event.summary as Record<string, unknown>).ticker)).toEqual([
      'AAPL',
      'MSFT',
    ]);
  });

  it('drops a batch after maxAttempts and stops retrying', async () => {
    const journal = new InteropJournal();
    const calls: FetchCall[] = [];
    const evidence = publisher({
      journal,
      fetchImpl: (async (url: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(url), init: init ?? {} });
        return { ok: false, status: 503 } as Response;
      }) as typeof fetch,
      batchSize: 2,
      maxAttempts: 2,
    });
    active.push(evidence);

    record(journal, 'AAPL');
    record(journal, 'MSFT');

    await evidence.flush();
    expect(evidence.status.value.pending).toBe(2);
    await evidence.flush();
    expect(evidence.status.value.pending).toBe(0);
    expect(evidence.status.value.dropped).toBe(2);

    await evidence.flush();
    expect(calls).toHaveLength(2);
  });

  it('bounds the queue and reports dropped evidence', () => {
    const journal = new InteropJournal();
    const evidence = publisher({
      journal,
      fetchImpl: okFetch([]),
      maxQueue: 10,
    });
    active.push(evidence);

    for (let index = 0; index < 14; index += 1) record(journal, `T${index}`);
    expect(evidence.status.value.pending).toBe(10);
    expect(evidence.status.value.dropped).toBe(4);
  });

  it('keeps evidence queued when fetch is disabled', async () => {
    const journal = new InteropJournal();
    const evidence = publisher({ journal, fetchImpl: null });
    active.push(evidence);

    record(journal);
    await evidence.flush();
    expect(evidence.status.value.pending).toBe(1);
    expect(evidence.status.value.lastError).toBe('fetch is unavailable');
  });

  it('stops observing the journal after dispose', () => {
    const journal = new InteropJournal();
    const evidence = publisher({ journal, fetchImpl: okFetch([]) });
    evidence.dispose();

    record(journal);
    expect(evidence.status.value.pending).toBe(0);
  });
});
