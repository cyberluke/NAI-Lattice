/**
 * N-Pilot bridge contract (v1).
 *
 * The existing Mastra N-Pilot sidecar lives in NAI OS; Lattice does not start a
 * second agent runtime. A host that embeds this dashboard MAY inject
 * `window.naiNpilot` with this narrow, permission-scoped surface:
 *
 *   publishContext(snapshot)  — the selected instrument/application context;
 *   research(request)         — hand a bounded research request to N-Pilot;
 *   raiseIntent(intent, ctx)  — invoke an authorized FDC3 intent through the
 *                               native execution boundary.
 *
 * The snapshot deliberately excludes telemetry record bodies, arbitrary context
 * payloads, user identity and credentials. When the bridge is absent the
 * Markets research panel remains a local FDC3 intent surface and says so.
 */

import type { Context } from '../extensions/contracts';
import type { LatticeInteropHub } from '../interop/hub';
import type { MarketProvenance } from '../markets/provider';

export interface NpilotInstrumentSnapshot {
  symbol: string;
  name: string | null;
}

export interface NpilotTimeRangeSnapshot {
  mode: 'live' | 'fixed';
  sinceMs: number | null;
  untilMs: number | null;
  preset: string | null;
}

export interface NpilotContextSnapshot {
  schema: 'nai.npilot.context.v1';
  selectedAt: string;
  instrument: NpilotInstrumentSnapshot | null;
  appIds: string[];
  fdc3TraceId: string | null;
  latticeTraceId: string | null;
  timeRange: NpilotTimeRangeSnapshot;
  provider: {
    id: string;
    provenance: MarketProvenance;
    asOfMs: number;
  } | null;
}

export interface NpilotResearchRequest {
  schema: 'nai.npilot.research.v1';
  question: string;
  snapshot: NpilotContextSnapshot;
}

export interface NpilotResearchResult {
  status: 'accepted' | 'unavailable';
  detail?: string;
  executionId?: string;
}

export interface NpilotBridge {
  readonly version: 1;
  publishContext?(snapshot: NpilotContextSnapshot): void | Promise<void>;
  research?(request: NpilotResearchRequest): Promise<NpilotResearchResult>;
}

/**
 * The reverse, dashboard-owned API. It is installed only while the host has
 * injected `window.naiNpilot`; the existing agent runtime calls it through the
 * native WebView bridge to read the selected context and invoke only the
 * intents below. There is no separate agent runtime and no general native API.
 */
export const NPILOT_AUTHORIZED_INTENTS = [
  'ViewChart',
  'ViewInstrument',
  'ViewNews',
  'ViewQuote',
  'ViewResearch',
  'ResearchInstrument',
] as const;

export type AuthorizedNpilotIntent = (typeof NPILOT_AUTHORIZED_INTENTS)[number];

export interface NpilotAgentIntentResult {
  ok: boolean;
  source?: string;
  error?: string;
}

export interface NpilotAgentApi {
  readonly version: 1;
  /** Current permission-scoped context snapshot. */
  context(): NpilotContextSnapshot;
  /** Raise an authorized intent through LatticeInteropHub. */
  raiseIntent(
    intent: AuthorizedNpilotIntent,
    context?: Context,
  ): Promise<NpilotAgentIntentResult>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Resolves only the declared v1 methods from the injected host object. No other
 * property is proxied, so a host cannot surprise a panel with an arbitrary API.
 */
export function getNpilotBridge(globalObject: unknown = globalThis): NpilotBridge | null {
  if (!isRecord(globalObject)) return null;
  const candidate = globalObject['naiNpilot'];
  if (!isRecord(candidate) || candidate['version'] !== 1) return null;
  const bridge: NpilotBridge = { version: 1 };
  const publishContext = candidate['publishContext'];
  if (typeof publishContext === 'function') {
    bridge.publishContext = (snapshot) =>
      publishContext.call(candidate, snapshot) as void | Promise<void>;
  }
  const research = candidate['research'];
  if (typeof research === 'function') {
    bridge.research = async (request) => {
      const result: unknown = await research.call(candidate, request);
      if (!isRecord(result) || (result['status'] !== 'accepted' && result['status'] !== 'unavailable')) {
        return { status: 'unavailable', detail: 'N-Pilot bridge returned an invalid result' };
      }
      return {
        status: result['status'],
        ...(typeof result['detail'] === 'string' ? { detail: result['detail'].slice(0, 400) } : {}),
        ...(typeof result['executionId'] === 'string'
          ? { executionId: result['executionId'].slice(0, 200) }
          : {}),
      };
    };
  }
  return bridge;
}

function instrumentContext(snapshot: NpilotContextSnapshot): Context | null {
  if (snapshot.instrument === null) return null;
  return {
    type: 'fdc3.instrument',
    id: { ticker: snapshot.instrument.symbol },
    ...(snapshot.instrument.name !== null && snapshot.instrument.name.length > 0
      ? { name: snapshot.instrument.name }
      : {}),
  };
}

/**
 * Installs the dashboard-owned reverse API for the existing agent runtime.
 *
 * The host must have injected `window.naiNpilot` first: that is the host's
 * declaration that it owns the N-Pilot integration. Without it this function is
 * a no-op, so a plain browser session never gains a global interop surface.
 */
export function installNpilotAgentApi(
  hub: LatticeInteropHub,
  snapshot: () => NpilotContextSnapshot,
  target: unknown = globalThis,
): () => void {
  if (!isRecord(target) || getNpilotBridge(target) === null) return () => {};
  const api: NpilotAgentApi = {
    version: 1,
    context: snapshot,
    async raiseIntent(intent, context) {
      if (!(NPILOT_AUTHORIZED_INTENTS as readonly string[]).includes(intent)) {
        return { ok: false, error: 'intent is not authorized for N-Pilot' };
      }
      if (
        intent === 'ResearchInstrument' &&
        (context === undefined || context.type !== 'nai.npilot.research')
      ) {
        return {
          ok: false,
          error: 'ResearchInstrument requires an nai.npilot.research context',
        };
      }
      const contextToUse = context ?? instrumentContext(snapshot());
      if (contextToUse === null) {
        return { ok: false, error: 'no selected instrument context' };
      }
      try {
        const resolution = await hub.raiseIntent(intent, contextToUse, undefined, {
          source: { appId: 'nai.npilot.agent' },
        });
        return { ok: true, source: resolution.source.appId };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'intent resolution failed',
        };
      }
    },
  };
  target['naiLatticeInterop'] = api;
  return () => {
    if (target['naiLatticeInterop'] === api) delete target['naiLatticeInterop'];
  };
}
