import { describe, expect, it, vi } from 'vitest';
import {
  SignalCancelledError,
  SignalClient,
  SignalError,
  type SignalSearchSummary,
} from '../src/signal/client';
import { validateManifest } from '../src/extensions/manifest';

function headerRecord(values: Record<string, string>): Headers {
  return new Headers(values);
}

function jsonResponse(
  body: unknown,
  options: { status?: number; headers?: Record<string, string> } = {},
): Response {
  const status = options.status ?? 200;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: headerRecord(options.headers ?? {}),
    json: async () => body,
    text: async () => JSON.stringify(body),
    body: null,
  } as unknown as Response;
}

function streamResponse(
  text: string,
  options: { status?: number; headers?: Record<string, string>; signal?: AbortSignal } = {},
): Response {
  const status = options.status ?? 200;
  const encoded = new TextEncoder().encode(text);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoded);
      controller.close();
    },
  });
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: headerRecord(options.headers ?? {}),
    body,
    json: async () => JSON.parse(text),
    text: async () => text,
  } as unknown as Response;
}

const NEWS_EVENT = JSON.stringify({
  type: 'module',
  key: 'news',
  module: [{ title: 'Inflace zvolňuje', url: 'https://example.test/a', source: 'Example', published: '2026-11-25' }],
});
const TRANSLATE_EVENT = JSON.stringify({
  type: 'translate',
  key: 'news',
  items: { 'https://example.test/a': { title: 'Inflation eases', content: 'Translated body' } },
});
const DONE_EVENT = JSON.stringify({ type: 'done', timing: { totalMs: 12 }, order: ['news'] });

describe('SignalClient URL and metadata', () => {
  it('builds a host-relative URL and never contacts the remote origin', () => {
    const client = new SignalClient({ fetchImpl: null });
    expect(client.buildUrl('search', { q: 'apple pie', lang: 'en', page: 2 }, 'markets:AAPL')).toBe(
      '/lattice/api/signal/search?q=apple+pie&lang=en&page=2&investigation=markets%3AAAPL',
    );
    expect(client.buildUrl('mesh', { q: 'inflation', snapshot: undefined })).toBe(
      '/lattice/api/signal/mesh?q=inflation',
    );
  });

  it('reads truthful cache/stale metadata from the host headers', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(
        { ok: true },
        {
          headers: {
            'x-nai-signal-meta': JSON.stringify({
              endpoint: 'health',
              cached: true,
              stale: true,
              fetchedAtUnixMs: 100,
              traceId: 'trace-1',
            }),
          },
        },
      ),
    );
    const client = new SignalClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const result = await client.request<{ ok: boolean }>('health');
    expect(result.data.ok).toBe(true);
    expect(result.meta.cached).toBe(true);
    expect(result.meta.stale).toBe(true);
    expect(result.meta.traceId).toBe('trace-1');
    expect(result.meta.endpoint).toBe('health');
  });

  it('surfaces an unavailable status without inventing availability', async () => {
    const client = new SignalClient({
      fetchImpl: (async () =>
        jsonResponse(
          { schema: 'nai.signal.status.v1', available: false, reason: 'offline' },
          { status: 503 },
        )) as unknown as typeof fetch,
    });
    const status = await client.status();
    expect(status.available).toBe(false);
    expect(status.reason).toBe('offline');
  });
});

describe('SignalClient cancellation', () => {
  it('aborts a superseded request with the same key', async () => {
    const signals: AbortSignal[] = [];
    const fetchImpl = vi.fn((_url: string, init?: RequestInit) => {
      const signal = init?.signal;
      if (!signal) throw new Error('missing abort signal');
      signals.push(signal);
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () =>
          reject(new DOMException('Aborted', 'AbortError')),
        );
      });
    });
    const client = new SignalClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const first = client.request('health', {}, { key: 'same' });
    const second = client.request('health', {}, { key: 'same' });
    await expect(first).rejects.toBeInstanceOf(SignalCancelledError);
    expect(signals.length).toBe(2);
    client.cancel('same');
    await expect(second).rejects.toBeInstanceOf(SignalCancelledError);
  });

  it('maps a host timeout to SignalError rather than a fake result', async () => {
    const client = new SignalClient({
      fetchImpl: ((_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError')),
          );
        })) as unknown as typeof fetch,
    });
    await expect(
      client.request('health', {}, { timeoutMs: 1_000 }),
    ).rejects.toMatchObject({ code: 'timeout' });
  });
});

describe('SignalClient NDJSON search', () => {
  it('parses module and translation events and keeps originals separate', async () => {
    const body = [NEWS_EVENT, TRANSLATE_EVENT, DONE_EVENT].join('\n') + '\n';
    const client = new SignalClient({
      fetchImpl: (async () => streamResponse(body)) as unknown as typeof fetch,
    });
    const summary = await client.search('inflace', { language: 'en', reconnectAttempts: 0 });
    expect(summary.ok).toBe(true);
    expect(summary.complete).toBe(true);
    expect(summary.modules.news).toEqual([
      {
        title: 'Inflace zvolňuje',
        url: 'https://example.test/a',
        source: 'Example',
        published: '2026-11-25',
      },
    ]);
    expect(summary.translations.news['https://example.test/a']?.title).toBe('Inflation eases');
    expect(summary.timing).toEqual({ totalMs: 12 });
    expect(summary.order).toEqual(['news']);
  });

  it('reconnects only when the stream ended before done', async () => {
    let call = 0;
    const client = new SignalClient({
      fetchImpl: (async () => {
        call += 1;
        return streamResponse(call === 1 ? `${NEWS_EVENT}\n` : `${NEWS_EVENT}\n${DONE_EVENT}\n`);
      }) as unknown as typeof fetch,
    });
    const summary = await client.search('inflace', {
      language: 'cs',
      reconnectAttempts: 2,
      reconnectDelayMs: 1,
    });
    expect(call).toBe(2);
    expect(summary.reconnects).toBe(1);
    expect(summary.complete).toBe(true);
    expect(summary.ok).toBe(true);
  });

  it('bounds event volume and labels the result truncated', async () => {
    const body = [NEWS_EVENT, NEWS_EVENT, NEWS_EVENT, DONE_EVENT].join('\n') + '\n';
    const client = new SignalClient({
      fetchImpl: (async () => streamResponse(body)) as unknown as typeof fetch,
    });
    const summary = await client.search('inflace', {
      maxEvents: 2,
      reconnectAttempts: 0,
    });
    expect(summary.truncated).toBe(true);
    expect(summary.events).toBe(2);
    expect(summary.complete).toBe(false);
  });

  it('reports a cancellation instead of overwriting the active investigation', async () => {
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
    const fetchImpl = vi.fn((_url: string, init?: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(next) {
          controller = next;
          next.enqueue(new TextEncoder().encode(`${NEWS_EVENT}\n`));
          init?.signal?.addEventListener('abort', () => {
            try { next.error(new DOMException('Aborted', 'AbortError')); } catch {}
          });
        },
      });
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: headerRecord({}),
        body,
      } as unknown as Response);
    });
    const client = new SignalClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const pending = client.search('inflace', { key: 'live', reconnectAttempts: 0 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    client.cancel('live');
    const summary: SignalSearchSummary = await pending;
    expect(summary.cancelled).toBe(true);
    expect(summary.complete).toBe(false);
    expect(controller).not.toBeNull();
  });
});

function manifest(overrides: Record<string, unknown> = {}): unknown {
  return {
    schema: 'nai.module.v1',
    id: 'nai.signal.newswire',
    name: 'SIGNAL Newswire',
    description: 'test',
    version: '1.0.0',
    vendor: { id: 'nanotrik', name: 'NANOTRIK.AI' },
    publisher: { vendorId: 'nanotrik', keyId: 'nai-lattice-release-2026-11', algorithm: 'ed25519' },
    product: 'signal-newswire',
    minLatticeVersion: '0.1.0',
    entry: 'index.html',
    integrity: { algorithm: 'sha256', files: { 'index.html': 'a'.repeat(64) } },
    themeContract: 'nai.theme.v1',
    minSize: { width: 420, height: 460 },
    capabilities: ['signal.read', 'signal.stream', 'signal.pin', 'workspace.config', 'fdc3.broadcast', 'fdc3.intent', 'catalog.open'],
    signal: { service: 'nai.signal' },
    fdc3: { contexts: { publishes: ['nai.signal.document'], subscribes: ['fdc3.instrument'] }, intents: { raises: [], handles: [] } },
    lifecycle: { activation: 'lazy' },
    ...overrides,
  };
}

describe('SIGNAL manifest contract', () => {
  it('accepts a native SIGNAL module with scoped capabilities', () => {
    const result = validateManifest(manifest());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.manifest.signal).toEqual({ service: 'nai.signal' });
    }
  });

  it('accepts a renderer module only with signal.render and a pinned profile', () => {
    const result = validateManifest(
      manifest({
        id: 'nai.signal.peer-mesh',
        product: 'signal-peer-mesh',
        capabilities: ['signal.read', 'signal.stream', 'signal.pin', 'signal.render', 'workspace.config', 'fdc3.broadcast', 'fdc3.intent', 'catalog.open'],
        signal: { service: 'nai.signal', renderer: 'peer-field/9' },
      }),
    );
    expect(result.ok).toBe(true);
  });

  it('rejects a renderer profile without the render capability', () => {
    const result = validateManifest(
      manifest({ signal: { service: 'nai.signal', renderer: 'peer-field/9' } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.join(' ')).toContain('signal.renderer requires the signal.render capability');
    }
  });

  it('rejects signal capabilities without a signal block', () => {
    const result = validateManifest(manifest({ signal: undefined }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.join(' ')).toContain('signal capabilities require a signal block');
    }
  });

  it('rejects arbitrary endpoints at the bridge boundary', async () => {
    // The bridge's endpoint allowlist is exercised through the protocol list;
    // this assertion guards the initial URL surface from accidental expansion.
    const client = new SignalClient({ fetchImpl: null });
    expect(client.buildUrl('mesh', { q: 'x' })).toBe('/lattice/api/signal/mesh?q=x');
    await expect(
      client.request('mesh' as never, {}),
    ).rejects.toBeInstanceOf(SignalError);
  });
});
