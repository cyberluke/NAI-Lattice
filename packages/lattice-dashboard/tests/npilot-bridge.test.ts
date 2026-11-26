import { describe, expect, it } from 'vitest';
import type { DirectoryApp } from '../src/extensions/contracts';
import { LatticeInteropHub } from '../src/interop/hub';
import {
  installNpilotAgentApi,
  type AuthorizedNpilotIntent,
  type NpilotAgentApi,
  type NpilotContextSnapshot,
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
