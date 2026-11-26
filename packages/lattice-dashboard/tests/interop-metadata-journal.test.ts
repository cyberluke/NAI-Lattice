import { describe, expect, it, vi } from 'vitest';
import type { DirectoryApp } from '../src/extensions/contracts';
import { LatticeInteropHub } from '../src/interop/hub';
import { InteropJournal } from '../src/interop/journal';
import {
  createContextMetadata,
  fromFdc3Metadata,
  sanitizeAppMetadata,
  toAppProvidableMetadata,
} from '../src/interop/metadata';

const FIXED = new Date('2026-11-26T00:00:00.000Z');

function directoryApp(
  appId: string,
  intents: string[],
  overrides: Partial<DirectoryApp> = {},
): DirectoryApp {
  return {
    appId,
    name: appId,
    title: appId,
    version: '1.0.0',
    vendor: { id: 'test', name: 'Test' },
    kind: 'builtin',
    intents,
    contexts: { publishes: [], subscribes: ['fdc3.instrument'] },
    capabilities: [],
    available: true,
    ...overrides,
  };
}

function makeHub(): { hub: LatticeInteropHub; journal: InteropJournal } {
  const journal = new InteropJournal();
  const hub = new LatticeInteropHub({
    journal,
    now: () => FIXED,
    traceIdFactory: () => 'generated-trace',
  });
  hub.setDirectoryProvider(() => [
    directoryApp('nai.lattice.markets-chart', ['ViewChart']),
    directoryApp('nai.lattice.markets-company', ['ViewInstrument']),
  ]);
  return { hub, journal };
}

describe('FDC3 3.0 metadata contract', () => {
  it('generates source/timestamp/traceId and forwards app-provided metadata', () => {
    const generated = createContextMetadata(
      { appId: 'nai.lattice.markets-watchlist' },
      undefined,
      () => FIXED,
      () => 'generated-trace',
    );
    expect(generated).toEqual({
      source: { appId: 'nai.lattice.markets-watchlist' },
      timestamp: FIXED.toISOString(),
      traceId: 'generated-trace',
    });

    const forwarded = createContextMetadata(
      { appId: 'app.one', instanceId: 'app.one@1' },
      { traceId: 'workflow-9', custom: { desk: 'equities' } },
      () => FIXED,
      () => 'unused',
    );
    expect(forwarded.traceId).toBe('workflow-9');
    expect(forwarded.source).toEqual({ appId: 'app.one', instanceId: 'app.one@1' });
    expect(forwarded.custom).toEqual({ desk: 'equities' });
    expect(toAppProvidableMetadata(forwarded)).toEqual({
      traceId: 'workflow-9',
      custom: { desk: 'equities' },
    });
    expect(toAppProvidableMetadata(forwarded)).not.toHaveProperty('source');
    expect(toAppProvidableMetadata(forwarded)).not.toHaveProperty('timestamp');
  });

  it('rejects malformed or unpaired signature metadata', () => {
    expect(sanitizeAppMetadata({ traceId: 'x' })).toEqual({
      ok: true,
      metadata: { traceId: 'x' },
    });
    expect(sanitizeAppMetadata({ unknown: true }).ok).toBe(false);
    expect(
      sanitizeAppMetadata({ signature: { protected: 'p', signature: 's' } }).ok,
    ).toBe(false);
    expect(
      sanitizeAppMetadata({
        signature: { protected: 'p', signature: 's' },
        antiReplay: { iat: 1, exp: 2, jti: 'j' },
      }).ok,
    ).toBe(true);
    expect(
      sanitizeAppMetadata({ custom: new Array(10).fill('x').join('') }).ok,
    ).toBe(false);
  });

  it('normalises external metadata and does not fabricate a missing source', () => {
    const metadata = fromFdc3Metadata({
      source: { appId: 'external.app', instanceId: 'external.app@2' },
      timestamp: FIXED,
      traceId: 'external-trace',
    });
    expect(metadata).toEqual({
      source: { appId: 'external.app', instanceId: 'external.app@2' },
      timestamp: FIXED.toISOString(),
      traceId: 'external-trace',
    });
    expect(fromFdc3Metadata({ timestamp: FIXED, traceId: 'x' })).toBeNull();
    expect(fromFdc3Metadata(null)).toBeNull();
  });
});

describe('LatticeInteropHub metadata, correlation and intent resolution', () => {
  it('delivers and retrieves ContextWithMetadata and records a redacted envelope', () => {
    const { hub, journal } = makeHub();
    const seen: Array<{ type: string; traceId: string | null }> = [];
    hub.addContextListener('fdc3.instrument', (context, metadata) => {
      seen.push({ type: context.type, traceId: metadata?.traceId ?? null });
    });

    hub.broadcast(
      {
        type: 'fdc3.instrument',
        id: { ticker: 'AAPL' },
        name: 'Apple',
        secret: 'must-not-be-recorded',
      },
      {
        source: { appId: 'nai.lattice.markets-watchlist' },
        metadata: { traceId: 'fdc3-workflow-1', custom: { private: 'must-not-be-recorded' } },
      },
    );

    expect(seen).toEqual([{ type: 'fdc3.instrument', traceId: 'fdc3-workflow-1' }]);
    const current = hub.getCurrentContextWithMetadata('fdc3.instrument');
    expect(current?.metadata.traceId).toBe('fdc3-workflow-1');
    expect(current?.metadata.source.appId).toBe('nai.lattice.markets-watchlist');

    const entry = journal.snapshot().at(-1);
    expect(entry).toMatchObject({
      kind: 'context.broadcast',
      direction: 'local',
      channel: 'nai.lattice',
      contextType: 'fdc3.instrument',
      fdc3TraceId: 'fdc3-workflow-1',
      latticeTraceId: null,
    });
    expect(entry?.summary).toMatchObject({ type: 'fdc3.instrument', ticker: 'AAPL', name: 'Apple' });
    expect(entry?.metadata).toMatchObject({ hasCustom: true });
    expect(JSON.stringify(entry)).not.toContain('must-not-be-recorded');
  });

  it('keeps the FDC3 trace separate from a Lattice trace and correlates later envelopes', () => {
    const { hub, journal } = makeHub();
    hub.broadcast(
      { type: 'nai.lattice.trace', traceId: 'lattice-trace-1', id: { traceId: 'lattice-trace-1' } },
      { origin: 'shell', source: { appId: 'nai.lattice.shell' } },
    );
    hub.broadcast(
      { type: 'fdc3.instrument', id: { ticker: 'MSFT' }, name: 'Microsoft' },
      { source: { appId: 'nai.lattice.markets-watchlist' } },
    );

    const last = journal.snapshot().at(-1);
    expect(last?.latticeTraceId).toBe('lattice-trace-1');
    expect(last?.fdc3TraceId).toBe('generated-trace');
    expect(last?.fdc3TraceId).not.toBe(last?.latticeTraceId);
  });

  it('does not invent metadata for an external 2.2-style context without metadata', () => {
    const { hub, journal } = makeHub();
    const received = hub.receiveExternal({
      type: 'fdc3.instrument',
      id: { ticker: 'TSLA' },
      name: 'Tesla',
    });
    expect(received).not.toBeNull();
    expect(hub.getCurrentContextWithMetadata('fdc3.instrument')).toBeNull();
    const entry = journal.snapshot().at(-1);
    expect(entry).toMatchObject({
      kind: 'context.received',
      direction: 'inbound',
      channel: 'external',
      source: null,
      contextType: 'fdc3.instrument',
    });
  });

  it('accepts external metadata and preserves source application identity', () => {
    const { hub, journal } = makeHub();
    hub.receiveExternal(
      { type: 'fdc3.instrument', id: { ticker: 'NVDA' }, name: 'NVIDIA' },
      {
        source: { appId: 'external.ticker', instanceId: 'external.ticker@1' },
        timestamp: FIXED,
        traceId: 'external-workflow',
      },
    );
    const current = hub.getCurrentContextWithMetadata('fdc3.instrument');
    expect(current?.metadata.source.appId).toBe('external.ticker');
    expect(journal.snapshot().at(-1)?.source).toMatchObject({ appId: 'external.ticker' });
  });

  it('clears channel context and emits contextCleared', () => {
    const { hub, journal } = makeHub();
    const cleared: Array<{ channelId: string; contextType: string | null }> = [];
    hub.onContextCleared((event) => cleared.push(event));
    hub.broadcast(
      { type: 'fdc3.instrument', id: { ticker: 'AAPL' } },
      { source: { appId: 'nai.lattice.markets-watchlist' } },
    );
    const result = hub.clearContext('fdc3.instrument');
    expect(result.cleared).toEqual(['fdc3.instrument']);
    expect(hub.getCurrentContext('fdc3.instrument')).toBeNull();
    expect(cleared).toEqual([{ channelId: 'nai.lattice', contextType: 'fdc3.instrument' }]);
    expect(journal.snapshot().at(-1)).toMatchObject({
      kind: 'context.cleared',
      contextType: 'fdc3.instrument',
    });
  });

  it('resolves intents with forwarded trace metadata and result metadata', async () => {
    const { hub, journal } = makeHub();
    const handled: Array<{ intent: string; traceId: string | null }> = [];
    hub.registerIntentHandler('nai.lattice.markets-chart', (intent, _context, metadata) => {
      handled.push({ intent, traceId: metadata?.traceId ?? null });
    });

    const resolution = await hub.raiseIntent(
      'ViewChart',
      { type: 'fdc3.instrument', id: { ticker: 'AAPL' } },
      undefined,
      {
        source: { appId: 'nai.lattice.markets-research' },
        metadata: { traceId: 'workflow-chart' },
      },
    );

    expect(resolution.source.appId).toBe('nai.lattice.markets-chart');
    expect(resolution.intent).toBe('ViewChart');
    expect(handled).toEqual([{ intent: 'ViewChart', traceId: 'workflow-chart' }]);
    const resultMetadata = await resolution.getResultMetadata();
    expect(resultMetadata.source.appId).toBe('nai.lattice.markets-chart');
    expect(resultMetadata.traceId).toBe('workflow-chart');

    const entries = journal.snapshot();
    expect(entries.at(-2)).toMatchObject({
      kind: 'intent.request',
      intent: 'ViewChart',
      resolution: 'pending',
      fdc3TraceId: 'workflow-chart',
    });
    expect(entries.at(-1)).toMatchObject({
      kind: 'intent.resolved',
      intent: 'ViewChart',
      resolution: 'resolved',
    });
  });

  it('rejects a failed handler and records intent.failed', async () => {
    const { hub, journal } = makeHub();
    hub.registerIntentHandler('nai.lattice.markets-chart', () => {
      throw new Error('boom');
    });
    await expect(
      hub.raiseIntent('ViewChart', { type: 'fdc3.instrument', id: { ticker: 'AAPL' } }),
    ).rejects.toThrow('boom');
    expect(journal.snapshot().at(-1)).toMatchObject({
      kind: 'intent.failed',
      intent: 'ViewChart',
      resolution: 'failed',
      error: 'boom',
    });
  });

  it('opens an app without broadcasting when explicitly requested', async () => {
    const { hub, journal } = makeHub();
    const opened: unknown[] = [];
    hub.registerOpener('nai.lattice.markets-chart', (context) => {
      opened.push(context);
    });
    await hub.openApp(
      'nai.lattice.markets-chart',
      { type: 'fdc3.instrument', id: { ticker: 'AAPL' } },
      { broadcast: false, source: { appId: 'nai.lattice.interop-directory' } },
    );
    expect(opened).toHaveLength(1);
    expect(hub.getCurrentContext('fdc3.instrument')).toBeNull();
    expect(journal.snapshot().at(-1)).toMatchObject({
      kind: 'app.open',
      destination: { appId: 'nai.lattice.markets-chart' },
    });
  });
});

describe('InteropJournal bounds and redaction', () => {
  it('records only whitelisted summaries and metadata flags', () => {
    const journal = new InteropJournal();
    journal.record({
      kind: 'context.broadcast',
      direction: 'local',
      context: {
        type: 'fdc3.instrument',
        id: { ticker: 'AAPL' },
        name: 'Apple',
        secret: 'hidden',
      },
      metadata: createContextMetadata(
        { appId: 'app' },
        { traceId: 't', custom: { secret: 'hidden' } },
        () => FIXED,
      ),
    });
    const entry = journal.snapshot()[0];
    expect(entry?.summary).toEqual({ type: 'fdc3.instrument', ticker: 'AAPL', name: 'Apple', customBytes: expect.any(Number) });
    expect(entry?.metadata).toMatchObject({ hasCustom: true, customBytes: expect.any(Number) });
    expect(JSON.stringify(entry)).not.toContain('hidden');
  });

  it('keeps only the newest bounded entries and notifies subscribers', () => {
    const journal = new InteropJournal(3);
    const onChange = vi.fn();
    const unsubscribe = journal.onChange(onChange);
    for (let index = 0; index < 5; index += 1) {
      journal.record({
        kind: 'context.broadcast',
        direction: 'local',
        context: { type: 'fdc3.instrument', id: { ticker: `S${index}` } },
      });
    }
    expect(journal.size()).toBe(3);
    expect(onChange).toHaveBeenCalledTimes(5);
    unsubscribe();
    journal.clear();
    expect(journal.size()).toBe(0);
  });
});
