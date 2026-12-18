/**
 * N-Pilot bridge contract (v1).
 *
 * The existing Mastra N-Pilot sidecar lives in NAI OS; Lattice does not start a
 * second agent runtime. A host that embeds this dashboard MAY inject
 * `window.naiNpilot` with this narrow, permission-scoped surface:
 *
 *   publishContext(snapshot)  — the selected instrument/application context;
 *   research(request)         — hand a bounded research request to N-Pilot;
 *   aiops(request)            — hand a bounded LUSI AIOps request to N-Pilot;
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

/**
 * LUSI AIOps cross-repo contract (owned by the Seelen-UI workstream).
 *
 * Lattice only defines and consumes this surface: it never invokes a Tauri
 * command, shell, pip, or config mutation directly. The context is deliberately
 * small — engine state, published lane metadata, discovery path, sample time and
 * a bounded diagnosis — and never carries raw telemetry records, tokens or
 * credentials. `backend` collapses LUSI's backend/provider alternatives into the
 * one contract field; callers must not infer a ready lane from model presence.
 */
export const NPILOT_AIOPS_PROMPT_LIMIT = 2_000;
export const NPILOT_AIOPS_CONTEXT_BYTES = 12 * 1024;

export type NpilotAIOpsIntent = 'diagnose' | 'plan' | 'apply';

export interface NpilotAIOpsLane {
  available: boolean | null;
  model: string | null;
  device: string | null;
  backend: string | null;
  detail: string | null;
}

export interface NpilotAIOpsContext {
  schema: 'nai.lusi.aiops.context.v1';
  product: 'lusi';
  version: string | null;
  state: string;
  lanes: Record<string, NpilotAIOpsLane>;
  discoveryPath: string | null;
  sampledAt: number | null;
  diagnosis: string[];
}

export interface NpilotAIOpsRequest {
  schema: 'nai.npilot.aiops.v1';
  product: 'lusi';
  skill: 'lusi-aiops';
  intent: NpilotAIOpsIntent;
  prompt: string;
  context: NpilotAIOpsContext;
}

export interface NpilotAIOpsResult {
  status: 'accepted' | 'unavailable';
  executionId?: string;
  detail?: string;
}

export type NpilotAIOpsRequestValidation =
  | { ok: true; request: NpilotAIOpsRequest }
  | { ok: false; error: string };

const AIOPS_MAX_LANES = 32;
const AIOPS_MAX_DIAGNOSIS = 16;
const AIOPS_MAX_STATE = 80;
const AIOPS_MAX_TEXT = 240;
const AIOPS_MAX_VERSION = 100;
const AIOPS_MAX_PATH = 260;
const AIOPS_MAX_DIAGNOSIS_TEXT = 320;
const AIOPS_LANE_KEY = /^(?!__proto__$|constructor$|prototype$)[A-Za-z0-9._-]{1,60}$/;

function shortText(value: unknown, limit: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > limit) return null;
  return trimmed;
}

function nullableShortText(value: unknown, limit: number): string | null {
  if (value === null || value === undefined) return null;
  return shortText(value, limit);
}

/**
 * Re-validates and re-bounds an AIOps request at the shell boundary. The
 * extension SDK is not a trust boundary: a signed package can still send an
 * oversized or structurally different object, and N-Pilot must never receive
 * unvalidated fields. The returned request is a newly constructed object with
 * only the declared v1 fields.
 */
export function validateNpilotAIOpsRequest(raw: unknown): NpilotAIOpsRequestValidation {
  if (!isRecord(raw)) return { ok: false, error: 'request must be an object' };
  if (raw['schema'] !== 'nai.npilot.aiops.v1') {
    return { ok: false, error: 'request.schema must be nai.npilot.aiops.v1' };
  }
  if (raw['product'] !== 'lusi') {
    return { ok: false, error: 'request.product must be lusi' };
  }
  if (raw['skill'] !== 'lusi-aiops') {
    return { ok: false, error: 'request.skill must be lusi-aiops' };
  }
  const intent = raw['intent'];
  if (intent !== 'diagnose' && intent !== 'plan' && intent !== 'apply') {
    return { ok: false, error: 'request.intent must be diagnose, plan or apply' };
  }
  const prompt = shortText(raw['prompt'], NPILOT_AIOPS_PROMPT_LIMIT);
  if (prompt === null) {
    return {
      ok: false,
      error: `request.prompt must have 1 to ${NPILOT_AIOPS_PROMPT_LIMIT} characters`,
    };
  }

  const context = raw['context'];
  if (!isRecord(context)) return { ok: false, error: 'request.context must be an object' };
  if (context['schema'] !== 'nai.lusi.aiops.context.v1') {
    return { ok: false, error: 'context.schema must be nai.lusi.aiops.context.v1' };
  }
  if (context['product'] !== 'lusi') {
    return { ok: false, error: 'context.product must be lusi' };
  }
  const state = shortText(context['state'], AIOPS_MAX_STATE);
  if (state === null) {
    return { ok: false, error: `context.state must have 1 to ${AIOPS_MAX_STATE} characters` };
  }
  const version = nullableShortText(context['version'], AIOPS_MAX_VERSION);
  const discoveryPath = nullableShortText(context['discoveryPath'], AIOPS_MAX_PATH);
  const sampledAtRaw = context['sampledAt'];
  const sampledAt =
    typeof sampledAtRaw === 'number' && Number.isFinite(sampledAtRaw)
      ? Math.trunc(sampledAtRaw)
      : null;

  const diagnosisRaw = context['diagnosis'];
  if (!Array.isArray(diagnosisRaw)) {
    return { ok: false, error: 'context.diagnosis must be an array' };
  }
  if (diagnosisRaw.length > AIOPS_MAX_DIAGNOSIS) {
    return { ok: false, error: `context.diagnosis exceeds ${AIOPS_MAX_DIAGNOSIS} items` };
  }
  const diagnosis: string[] = [];
  for (const item of diagnosisRaw) {
    const text = shortText(item, AIOPS_MAX_DIAGNOSIS_TEXT);
    if (text === null) {
      return { ok: false, error: 'context.diagnosis contains an invalid item' };
    }
    diagnosis.push(text);
  }

  const lanesRaw = context['lanes'];
  if (!isRecord(lanesRaw)) return { ok: false, error: 'context.lanes must be an object' };
  const laneKeys = Object.keys(lanesRaw);
  if (laneKeys.length > AIOPS_MAX_LANES) {
    return { ok: false, error: `context.lanes exceeds ${AIOPS_MAX_LANES} entries` };
  }
  const lanes: Record<string, NpilotAIOpsLane> = Object.create(null) as Record<
    string,
    NpilotAIOpsLane
  >;
  for (const key of laneKeys) {
    if (!AIOPS_LANE_KEY.test(key)) {
      return { ok: false, error: `context.lanes has an invalid key: ${key}` };
    }
    const lane = lanesRaw[key];
    if (!isRecord(lane)) {
      return { ok: false, error: `context.lanes.${key} must be an object` };
    }
    lanes[key] = {
      available: typeof lane['available'] === 'boolean' ? lane['available'] : null,
      model: nullableShortText(lane['model'], AIOPS_MAX_TEXT),
      device: nullableShortText(lane['device'], AIOPS_MAX_TEXT),
      backend: nullableShortText(lane['backend'], AIOPS_MAX_TEXT),
      detail: nullableShortText(lane['detail'], AIOPS_MAX_TEXT),
    };
  }

  const boundedContext: NpilotAIOpsContext = {
    schema: 'nai.lusi.aiops.context.v1',
    product: 'lusi',
    version,
    state,
    lanes,
    discoveryPath,
    sampledAt,
    diagnosis,
  };
  const bytes = new TextEncoder().encode(JSON.stringify(boundedContext)).byteLength;
  if (bytes > NPILOT_AIOPS_CONTEXT_BYTES) {
    return {
      ok: false,
      error: `context exceeds ${NPILOT_AIOPS_CONTEXT_BYTES} bytes`,
    };
  }

  return {
    ok: true,
    request: {
      schema: 'nai.npilot.aiops.v1',
      product: 'lusi',
      skill: 'lusi-aiops',
      intent,
      prompt,
      context: boundedContext,
    },
  };
}

export interface NpilotBridge {
  readonly version: 1;
  publishContext?(snapshot: NpilotContextSnapshot): void | Promise<void>;
  research?(request: NpilotResearchRequest): Promise<NpilotResearchResult>;
  aiops?(request: NpilotAIOpsRequest): Promise<NpilotAIOpsResult>;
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
  const aiops = candidate['aiops'];
  if (typeof aiops === 'function') {
    bridge.aiops = async (request) => {
      const result: unknown = await aiops.call(candidate, request);
      if (!isRecord(result) || (result['status'] !== 'accepted' && result['status'] !== 'unavailable')) {
        return { status: 'unavailable', detail: 'N-Pilot bridge returned an invalid AIOps result' };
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

