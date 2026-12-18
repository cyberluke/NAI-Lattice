import { describe, expect, it } from 'vitest';
import type { DirectoryApp } from '../src/extensions/contracts';
import { LatticeInteropHub } from '../src/interop/hub';
import {
  installNpilotAgentApi,
  validateNpilotAIOpsRequest,
  type AuthorizedNpilotIntent,
  type NpilotAgentApi,
  type NpilotContextSnapshot,
  type NpilotAIOpsRequest,
} from '../src/npilot/bridge';

const SNAPSHOT: NpilotContextSnapshot = {
  schema: 'nai.npilot.context.v1',
  selectedAt: '2026-11-26T00:00:00.000Z',
  instrument: { symbol: 'AAPL', name: 'Apple' },
  appIds: ['nai.lattice.markets-chart'],
  fdc3TraceId: 'fdc3-workflow',
  latticeTraceId: 'lattice-trace',
  timeRange: { mode: 'live', sinceMs: null, untilMs: null, preset: 'LIVE' },
  provider: { id: 'demo', provenance: 'demo', asOfMs: 0 },
};

const CHART_APP: DirectoryApp = {
  appId: 'nai.lattice.markets-chart',
  name: 'Markets Chart',
  title: 'Markets Chart',
  version: '1.0.0',
  vendor: { id: 'test', name: 'Test' },
  kind: 'builtin',
  moduleType: 'markets-chart',
  intents: ['ViewChart'],
  contexts: { publishes: [], subscribes: ['fdc3.instrument'] },
  capabilities: [],
  available: true,
};

function makeHub(): LatticeInteropHub {
  const hub = new LatticeInteropHub();
  hub.setDirectoryProvider(() => [CHART_APP]);
  return hub;
}

function aiopsRequest(overrides: Partial<NpilotAIOpsRequest> = {}): NpilotAIOpsRequest {
  return {
    schema: 'nai.npilot.aiops.v1',
    product: 'lusi',
    skill: 'lusi-aiops',
    intent: 'diagnose',
    prompt: 'Why is the LUSI v1 lane unavailable?',
    context: {
      schema: 'nai.lusi.aiops.context.v1',
      product: 'lusi',
      version: '0.8.1.dev0',
      state: 'degraded',
      lanes: {
        'lusi-v1': {
          available: false,
          model: 'lusi-v1',
          device: 'gpu:0',
          backend: 'vulkan',
          detail: 'lane is not published',
        },
      },
      discoveryPath: 'C:\\LUSI\\models',
      sampledAt: 1_800_000_000_000,
      diagnosis: ['v1 lane is not published by the engine'],
    },
    ...overrides,
  };
}

describe('N-Pilot AIOps request validation', () => {
  it('constructs a bounded request with only declared fields', () => {
    const raw = aiopsRequest() as unknown as Record<string, unknown>;
    raw['extra'] = 'drop me';
    (raw['context'] as Record<string, unknown>)['extra'] = 'drop me too';
    const validated = validateNpilotAIOpsRequest(raw);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    expect(validated.request).not.toHaveProperty('extra');
    expect(validated.request.context).not.toHaveProperty('extra');
    expect(validated.request.context.lanes).toHaveProperty('lusi-v1');
  });

  it('rejects an oversized prompt', () => {
    const validated = validateNpilotAIOpsRequest(
      aiopsRequest({ prompt: 'x'.repeat(2_001) }),
    );
    expect(validated).toMatchObject({ ok: false, error: expect.stringContaining('prompt') });
  });

  it('rejects too many lanes', () => {
    const lanes = Object.fromEntries(
      Array.from({ length: 33 }, (_, index) => [
        `lane-${index}`,
        { available: null, model: null, device: null, backend: null, detail: null },
      ]),
    );
    const request = aiopsRequest();
    request.context.lanes = lanes;
    const validated = validateNpilotAIOpsRequest(request);
    expect(validated).toMatchObject({ ok: false, error: expect.stringContaining('lanes') });
  });

  it('rejects a prototype-polluting lane key', () => {
    const request = aiopsRequest();
    request.context.lanes = JSON.parse(
      '{"__proto__":{"available":true,"model":null,"device":null,"backend":null,"detail":null}}',
    ) as NpilotAIOpsRequest['context']['lanes'];
    const validated = validateNpilotAIOpsRequest(request);
    expect(validated).toMatchObject({ ok: false, error: expect.stringContaining('invalid key') });
  });

  it('rejects a context over the 12 KiB contract', () => {
    const request = aiopsRequest();
    request.context.diagnosis = Array.from({ length: 16 }, () => 'x'.repeat(300));
    request.context.lanes = Object.fromEntries(
      Array.from({ length: 32 }, (_, index) => [
        `lane-${index}`,
        {
          available: true,
          model: 'm'.repeat(200),
          device: 'd'.repeat(200),
          backend: 'b'.repeat(200),
          detail: 'x'.repeat(200),
        },
      ]),
    );
    const validated = validateNpilotAIOpsRequest(request);
    expect(validated).toMatchObject({ ok: false, error: expect.stringContaining('exceeds') });
  });
});

describe('N-Pilot reverse interop API', () => {
  it('does not install a global surface without the host declaration', () => {
    const target: Record<string, unknown> = {};
    const uninstall = installNpilotAgentApi(makeHub(), () => SNAPSHOT, target);
    expect(target).not.toHaveProperty('naiLatticeInterop');
    uninstall();
  });

  it('exposes the selected context and raises only authorized intents', async () => {
    const target: Record<string, unknown> = { naiNpilot: { version: 1 } };
    const hub = makeHub();
    let handled = 0;
    hub.registerIntentHandler('nai.lattice.markets-chart', () => {
      handled += 1;
    });
    const uninstall = installNpilotAgentApi(hub, () => SNAPSHOT, target);
    const api = target['naiLatticeInterop'] as NpilotAgentApi;
    expect(api.version).toBe(1);
    expect(api.context()).toEqual(SNAPSHOT);

    await expect(api.raiseIntent('ViewChart')).resolves.toEqual({
      ok: true,
      source: 'nai.lattice.markets-chart',
    });
    expect(handled).toBe(1);

    await expect(api.raiseIntent('ResearchInstrument')).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('nai.npilot.research'),
    });

    await expect(
      api.raiseIntent('DeleteEverything' as unknown as AuthorizedNpilotIntent),
    ).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('not authorized'),
    });

    uninstall();
    expect(target).not.toHaveProperty('naiLatticeInterop');
  });
});
