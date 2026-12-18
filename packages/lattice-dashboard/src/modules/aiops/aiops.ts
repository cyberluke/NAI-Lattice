/**
 * Pure LUSI AIOps view model.
 *
 * The host already sanitises `models/v1` capabilities: no discovery token,
 * telemetry record or credential reaches this module. This file only classifies
 * the published lane facts and builds the bounded N-Pilot context/prompt. It
 * never performs a repair and never turns a missing signal into a ready lane.
 */

import type {
  HostLusiApi,
  HostLusiMetrics,
  HostLusiOllamaCompat,
  LusiOrchestratorOverview,
} from '../../host/host-metrics';
import {
  NPILOT_AIOPS_PROMPT_LIMIT,
  type NpilotAIOpsContext,
  type NpilotAIOpsIntent,
  type NpilotAIOpsLane,
} from '../../npilot/bridge';

export type AiopsLaneState = 'ready' | 'unavailable' | 'stale' | 'unknown';

export interface AiopsLaneView {
  lane: string;
  available: boolean | null;
  model: string | null;
  device: string | null;
  backend: string | null;
  provider: string | null;
  detail: string | null;
  state: AiopsLaneState;
  reason: string | null;
}

export interface AiopsView {
  present: boolean;
  state: string;
  protocol: string | null;
  version: string | null;
  port: number | null;
  apiVersion: string | null;
  instanceId: string | null;
  pid: number | null;
  contractHash: string | null;
  baseUrl: string | null;
  modelsUrl: string | null;
  apis: HostLusiApi[];
  ollamaCompat: HostLusiOllamaCompat | null;
  sampledAt: number | null;
  discoveryPath: string | null;
  reason: string | null;
  lanes: AiopsLaneView[];
  /** Lanes whose state is not `ready`, including unknown and stale. */
  nonReady: number;
  orchestrator: LusiOrchestratorOverview | null;
  orchestratorFindings: string[];
  diagnosis: string[];
}

/**
 * Lanes the current LUSI models/v1 contract publishes. An absent lane is
 * reported as unknown; optional lanes are never assumed healthy or broken.
 */
export const AIOPS_EXPECTED_LANES = [
  'chat',
  'vision',
  'stt',
  'tts',
  'ocr',
  'embeddings',
  'rerank',
] as const;

const MAX_LANES = 32;
const MAX_DIAGNOSIS = 16;
const MAX_DIAGNOSIS_CHARS = 320;
const MAX_FIELD_CHARS = 240;

function bounded(value: string | null, limit: number): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  return trimmed.length > limit ? `${trimmed.slice(0, limit)}…` : trimmed;
}

function pushDiagnosis(target: string[], message: string): void {
  if (target.length >= MAX_DIAGNOSIS) return;
  const text = bounded(message, MAX_DIAGNOSIS_CHARS);
  if (text === null) return;
  if (!target.includes(text)) target.push(text);
}

export function laneState(
  engineState: string,
  available: boolean | null,
): AiopsLaneState {
  if (engineState !== 'live') return 'stale';
  if (available === true) return 'ready';
  if (available === false) return 'unavailable';
  return 'unknown';
}

/**
 * Maps the stable LUSI lane detail codes to an operator-facing diagnosis. The
 * original detail remains visible on the lane; this only explains it.
 */
export function detailDiagnosis(lane: string, detail: string | null): string | null {
  if (detail === null) return null;
  const code = detail.trim();
  if (code.length === 0) return null;
  const upper = code.toUpperCase();
  if (upper.includes('TTS_RUNTIME_MISSING')) {
    return `${lane}: runtime missing (TTS_RUNTIME_MISSING) — the optional Supertonic runtime is not installed. Model/config presence is not readiness; repair belongs to N-Pilot.`;
  }
  if (upper.includes('TTS_MODELS_MISSING')) {
    return `${lane}: model/weights missing (TTS_MODELS_MISSING) — the Supertonic-3 weights are not available locally; do not present this lane as ready.`;
  }
  if (upper.includes('TTS_BUSY')) {
    return `${lane}: transient TTS_BUSY — the engine is busy, not missing; re-check after the current job completes.`;
  }
  if (upper.includes('BEEHIVE_NOT_RUNNING')) {
    return `${lane}: engine is provisioned but not running — start the owned Beehive engine or run the provision command; Lattice did not start it.`;
  }
  if (upper.includes('RETRIEVAL_MODELS_MISSING')) {
    return `${lane}: model/config missing (RETRIEVAL_MODELS_MISSING) — Qwen3 embedding/rerank OpenVINO IR files are absent; install them through the owning setup flow.`;
  }
  if (upper.includes('CHAT_MODEL_UNCONFIGURED')) {
    return `${lane}: model config missing (CHAT_MODEL_UNCONFIGURED) — no chat model is configured.`;
  }
  if (upper.includes('CHAT_UPSTREAM_UNCONFIGURED')) {
    return `${lane}: upstream config missing (CHAT_UPSTREAM_UNCONFIGURED) — no OpenAI-compatible upstream is configured.`;
  }
  if (upper.includes('OV_RUNTIME_NOT_FOUND')) {
    return `${lane}: runtime missing (OV_RUNTIME_NOT_FOUND) — the OpenVINO runtime/interpreter is not installed or not discoverable.`;
  }
  if (upper.includes('LUSI_LANE_UNBUNDLED')) {
    return `${lane}: lane intentionally unbundled/disabled (LUSI_LANE_UNBUNDLED) — not a runtime fault.`;
  }
  if (/MISSING|NOT_FOUND|NOT PRESENT|UNCONFIGURED|NOT INSTALLED/.test(upper)) {
    return `${lane}: missing model/config/runtime reported by LUSI (${code.slice(0, 120)}).`;
  }
  if (upper.includes('PROBE_FAILED')) {
    return `${lane}: discovery probe failed (${code.slice(0, 120)}); availability is unproven.`;
  }
  return null;
}

function laneReason(state: AiopsLaneState, lane: AiopsLaneView): string | null {
  if (state === 'ready') {
    if (lane.model === null) {
      return `${lane.lane}: reports ready without a model identity; treat readiness as unverified.`;
    }
    return null;
  }
  if (state === 'stale') {
    return `${lane.lane}: engine is not live; its published availability is stale.`;
  }
  const mapped = detailDiagnosis(lane.lane, lane.detail);
  if (mapped !== null) return mapped;
  if (state === 'unavailable') {
    if (lane.detail !== null) {
      return `${lane.lane}: unavailable — ${bounded(lane.detail, 160)}; cause not mapped.`;
    }
    return `${lane.lane}: unavailable with no detail; cause unknown (no repair is inferred).`;
  }
  return `${lane.lane}: availability not published (null); state is unknown, not healthy.`;
}

export function buildAiopsView(lusi: HostLusiMetrics | null): AiopsView {
  if (lusi === null) {
    return {
      present: false,
      state: 'unknown',
      protocol: null,
      version: null,
      port: null,
      apiVersion: null,
      instanceId: null,
      pid: null,
      contractHash: null,
      baseUrl: null,
      modelsUrl: null,
      apis: [],
      ollamaCompat: null,
      sampledAt: null,
      discoveryPath: null,
      reason: null,
      lanes: [],
      nonReady: 0,
      orchestrator: null,
      orchestratorFindings: [],
      diagnosis: [
        'LUSI discovery is absent from host metrics: engine state, lanes and models are unknown, not healthy. Host & GPU reports the same absence.',
      ],
    };
  }

  const engineState = bounded(lusi.state, 40) ?? 'unknown';
  const lanes = Object.entries(lusi.capabilities)
    .filter(([lane]) => lane.length > 0 && lane.length <= 60)
    .slice(0, MAX_LANES)
    .map(([lane, capability]): AiopsLaneView => {
      const state = laneState(engineState, capability.available);
      const view: AiopsLaneView = {
        lane,
        available: capability.available,
        model: bounded(capability.model, MAX_FIELD_CHARS),
        device: bounded(capability.device, 80),
        backend: bounded(capability.backend, 120),
        provider: bounded(capability.provider, 120),
        detail: bounded(capability.detail, MAX_FIELD_CHARS),
        state,
        reason: null,
      };
      return { ...view, reason: laneReason(state, view) };
    })
    .sort((left, right) => left.lane.localeCompare(right.lane));

  const diagnosis: string[] = [];
  const reason = bounded(lusi.reason, 400);
  if (engineState === 'live') {
    const ready = lanes.filter((lane) => lane.state === 'ready').length;
    pushDiagnosis(
      diagnosis,
      `LUSI engine is live: ${ready}/${lanes.length} published lanes ready, ${lanes.length - ready} not ready.`,
    );
  } else if (engineState === 'not_running') {
    pushDiagnosis(
      diagnosis,
      `LUSI engine is not running${reason === null ? '' : `: ${reason}`}. Every lane is unknown; a missing models.json is not evidence about the models themselves.`,
    );
  } else if (engineState === 'unreachable') {
    pushDiagnosis(
      diagnosis,
      `LUSI discovery is stale or unreachable${reason === null ? '' : `: ${reason}`}. Published lane readiness cannot be trusted until models/v1 answers again.`,
    );
  } else {
    pushDiagnosis(
      diagnosis,
      `LUSI engine state "${engineState}" is not live${reason === null ? '' : `: ${reason}`}. Lane readiness is stale/unknown.`,
    );
  }
  if (reason !== null && engineState === 'live') {
    pushDiagnosis(diagnosis, `LUSI gateway reports: ${reason}`);
  }

  if (lanes.length === 0) {
    pushDiagnosis(
      diagnosis,
      engineState === 'live'
        ? 'LUSI is live but published no capability lane; every lane is absent/unknown and no model is assumed.'
        : 'LUSI published no capability lane; absence is unknown, not a healthy empty set.',
    );
  }

  // Group the standard causes instead of repeating one sentence per lane.
  // A lane-specific mapped cause still gets its own bounded entry.
  const staleLanes: string[] = [];
  const unavailableUnknown: string[] = [];
  const notPublished: string[] = [];
  const unverified: string[] = [];
  const otherReasons: string[] = [];
  for (const lane of lanes) {
    if (lane.reason === null) continue;
    if (lane.state === 'stale') staleLanes.push(lane.lane);
    else if (lane.state === 'ready') unverified.push(lane.lane);
    else if (lane.state === 'unavailable' && lane.detail === null) unavailableUnknown.push(lane.lane);
    else if (lane.state === 'unknown' && lane.available === null) notPublished.push(lane.lane);
    else otherReasons.push(lane.reason);
  }
  const laneList = (names: string[]): string =>
    names.length <= 8
      ? names.join(', ')
      : `${names.slice(0, 8).join(', ')} +${names.length - 8} more`;
  if (staleLanes.length > 0) {
    pushDiagnosis(
      diagnosis,
      `stale while the engine is not live: ${laneList(staleLanes)} — published availability cannot be trusted.`,
    );
  }
  if (unavailableUnknown.length > 0) {
    pushDiagnosis(
      diagnosis,
      `unavailable with no published detail: ${laneList(unavailableUnknown)} — cause unknown; no repair is inferred.`,
    );
  }
  if (notPublished.length > 0) {
    pushDiagnosis(
      diagnosis,
      `availability not published: ${laneList(notPublished)} — state unknown, not healthy.`,
    );
  }
  if (unverified.length > 0) {
    pushDiagnosis(
      diagnosis,
      `ready without a model identity: ${laneList(unverified)} — readiness unverified.`,
    );
  }
  for (const entry of otherReasons) pushDiagnosis(diagnosis, entry);

  if (engineState === 'live' && lanes.length > 0) {
    const published = new Set(lanes.map((lane) => lane.lane));
    for (const expected of AIOPS_EXPECTED_LANES) {
      if (!published.has(expected)) {
        pushDiagnosis(
          diagnosis,
          `${expected}: lane absent from models/v1 capabilities; availability is unknown (not assumed healthy).`,
        );
      }
    }
    for (const model of lusi.npuModels.slice(0, MAX_LANES)) {
      if (!published.has(model.lane)) {
        pushDiagnosis(
          diagnosis,
          `${model.lane}: NPU model entry is present but the lane is absent from capabilities; state is unknown.`,
        );
      } else if (model.available === false) {
        pushDiagnosis(
          diagnosis,
          `${model.lane}: NPU model entry reports available=false${model.detail === null ? '' : ` (${bounded(model.detail, 160)})`}.`,
        );
      }
    }
  }

  if (lusi.baseUrl !== null) {
    pushDiagnosis(
      diagnosis,
      `LUSI loopback endpoint ${lusi.baseUrl} (${lusi.protocol ?? 'protocol not reported'}${
        lusi.apiVersion === null ? '' : `, API ${lusi.apiVersion}`
      }${lusi.port === null ? '' : `, port ${lusi.port}`}).`,
    );
  }

  if (lusi.laneErrors !== null) {
    for (const [laneName, err] of Object.entries(lusi.laneErrors)) {
      pushDiagnosis(diagnosis, `${laneName}: lane error ${bounded(err, 160) ?? err}.`);
    }
  }

  const orchestrator = lusi.orchestrator ?? null;
  const orchestratorFindings: string[] = [];
  if (orchestrator !== null) {
    for (const dev of orchestrator.physicalDevices) {
      const statusUpper = dev.status.toUpperCase();
      if (statusUpper === 'QUARANTINED' || statusUpper === 'UNAVAILABLE') {
        const msg = `Device ${dev.name} (${dev.id}) is ${statusUpper}; Kelvin excludes it from active placement.`;
        pushDiagnosis(orchestratorFindings, msg);
        pushDiagnosis(diagnosis, msg);
      } else if (
        dev.vramUsedBytes !== null &&
        dev.vramBudgetBytes !== null &&
        dev.vramBudgetBytes > 0 &&
        dev.vramUsedBytes / dev.vramBudgetBytes >= 0.9
      ) {
        const pct = Math.round((dev.vramUsedBytes / dev.vramBudgetBytes) * 100);
        const msg = `VRAM pressure on ${dev.name} (${pct}% used); large model loads risk WDDM/shared-RAM spill.`;
        pushDiagnosis(orchestratorFindings, msg);
        pushDiagnosis(diagnosis, msg);
      }
    }

    for (const lane of orchestrator.priorityLanes) {
      const quarantinedSteps = lane.steps.filter((s) => s.status.toLowerCase() === 'quarantined');
      const unavailableHighPriority = lane.steps.filter(
        (s) => s.status.toLowerCase() === 'unavailable' && (lane.activeStep === null || s.index < lane.activeStep),
      );
      if (quarantinedSteps.length > 0) {
        const first = quarantinedSteps[0]!;
        const msg = `Placement fallback on ${lane.workload}: step #${first.index} (${first.device ?? first.deviceClass ?? 'device'}) quarantined${first.reason ? ` (${first.reason})` : ''}; active=${lane.activeDevice ?? 'standby'}.`;
        pushDiagnosis(orchestratorFindings, msg);
        pushDiagnosis(diagnosis, msg);
      } else if (unavailableHighPriority.length > 0) {
        const first = unavailableHighPriority[0]!;
        const msg = `Placement fallback on ${lane.workload}: preferred ${first.provider ?? first.deviceClass ?? 'device'} unavailable${first.reason ? ` (${first.reason})` : ''}; placed on ${lane.activeDevice ?? 'standby'} (${lane.activeProvider ?? lane.activeBackend ?? 'unknown'}).`;
        pushDiagnosis(orchestratorFindings, msg);
        pushDiagnosis(diagnosis, msg);
      }
    }

    for (const model of orchestrator.loadedModels) {
      const matchedLane = model.workload
        ? orchestrator.priorityLanes.find((l) => l.workload === model.workload)
        : undefined;
      const rawResUpper = model.residency.toUpperCase();
      const confirmedExecution =
        model.executionMeasured === true ||
        rawResUpper === 'ACTIVE' ||
        rawResUpper === 'WARM_READY' ||
        model.p50LatencyMs !== null;
      const devLookupId = model.actualPhysicalDevice ?? (confirmedExecution ? model.deviceId : null);
      const matchedDev = devLookupId
        ? orchestrator.physicalDevices.find((d) => d.id === devLookupId)
        : undefined;
      const reqPlacement =
        model.requestedPlacement ??
        matchedLane?.requestedPlacement ??
        matchedLane?.defaultPlacement ??
        'Elastic';
      const actBackend =
        model.actualBackend ??
        (confirmedExecution
          ? (model.provider ?? matchedLane?.activeBackend ?? matchedLane?.activeProvider ?? model.runtime)
          : null) ??
        'unmeasured';
      const actDevice =
        model.actualPhysicalDevice ??
        (confirmedExecution ? (model.deviceId ?? matchedLane?.activeDevice) : null) ??
        'unmeasured';
      const execLower = (model.executionState ?? '').toLowerCase();
      const effectiveResidency =
        matchedDev?.status.toUpperCase() === 'QUARANTINED'
          ? 'QUARANTINED'
          : execLower === 'draining' || rawResUpper === 'DRAINING'
            ? 'Draining'
            : rawResUpper;

      if (effectiveResidency === 'ABSENT' || effectiveResidency === 'HOST_CACHED') {
        const msg = `Residency ${model.id}: ${effectiveResidency} on ${actDevice}${model.migrationMode ? ` (${model.migrationMode})` : ''} [requestedPlacement=${reqPlacement}, actualBackend=${actBackend}, actualPhysicalDevice=${actDevice}]; first call incurs load latency.`;
        pushDiagnosis(orchestratorFindings, msg);
        pushDiagnosis(diagnosis, msg);
      } else if (effectiveResidency === 'Draining' || effectiveResidency === 'QUARANTINED') {
        const msg = `Residency ${model.id}: ${effectiveResidency} on ${actDevice} [requestedPlacement=${reqPlacement}, actualBackend=${actBackend}, actualPhysicalDevice=${actDevice}]; workload migration/quarantine active.`;
        pushDiagnosis(orchestratorFindings, msg);
        pushDiagnosis(diagnosis, msg);
      } else {
        pushDiagnosis(
          orchestratorFindings,
          `Placement ${model.id}: residency=${effectiveResidency}, requestedPlacement=${reqPlacement}, actualBackend=${actBackend}, actualPhysicalDevice=${actDevice}${model.migrationMode ? `, migration=${model.migrationMode}` : ''}.`,
        );
      }
      if (model.rtf !== null && model.rtf > 1.0) {
        const msg = `Real-time factor warning on ${model.id}: RTF=${model.rtf.toFixed(2)} (>1.0) on ${model.provider ?? model.deviceClass ?? 'active target'}.`;
        pushDiagnosis(orchestratorFindings, msg);
        pushDiagnosis(diagnosis, msg);
      }
    }

    const activeBrowsers = orchestrator.browserEndpoints.filter((ep) => ep.webgpuActive === true);
    if (activeBrowsers.length > 0) {
      const gpuDevices = orchestrator.physicalDevices.filter((d) =>
        d.class.toLowerCase() === 'dgpu' || d.class.toLowerCase() === 'igpu',
      );
      const gpuModels = orchestrator.loadedModels.filter((m) => {
        const cls = (m.deviceClass ?? '').toLowerCase();
        const prov = (m.provider ?? '').toLowerCase();
        return cls === 'dgpu' || cls === 'igpu' || prov.includes('cuda') || prov.includes('vulkan');
      });
      for (const ep of activeBrowsers) {
        const epAdapter = (ep.adapterName ?? '').toLowerCase();
        const matchingDev = gpuDevices.find((d) => {
          const dName = d.name.toLowerCase();
          return epAdapter.length > 0 && (dName.includes(epAdapter) || epAdapter.includes(dName));
        });
        if (matchingDev !== undefined || gpuModels.length > 0) {
          const targetDesc = matchingDev?.name ?? ep.adapterName ?? ep.adapterLuid ?? 'shared GPU';
          const modelList = gpuModels.map((m) => m.name || m.id).slice(0, 3).join(', ');
          const msg = `WDDM contention risk: ${ep.client} WebGPU is active on ${targetDesc}${
            modelList ? ` alongside native GPU model(s) [${modelList}]` : ''
          }; Kelvin coordinates priority/preemption.`;
          pushDiagnosis(orchestratorFindings, msg);
          pushDiagnosis(diagnosis, msg);
        }
      }
    }
  }

  return {
    present: true,
    state: engineState,
    protocol: bounded(lusi.protocol, 60),
    version: bounded(lusi.version, 80),
    port: lusi.port,
    apiVersion: bounded(lusi.apiVersion, 40),
    instanceId: bounded(lusi.instanceId, 80),
    pid: lusi.pid,
    contractHash: bounded(lusi.contractHash, 64),
    baseUrl: lusi.baseUrl,
    modelsUrl: lusi.modelsUrl,
    apis: lusi.apis,
    ollamaCompat: lusi.ollamaCompat,
    sampledAt: lusi.sampledAt,
    discoveryPath: bounded(lusi.discoveryPath, 260),
    reason,
    lanes,
    nonReady: lanes.filter((lane) => lane.state !== 'ready').length,
    orchestrator,
    orchestratorFindings,
    diagnosis: diagnosis.slice(0, MAX_DIAGNOSIS),
  };
}

/** Small, secret-free context; raw telemetry records and tokens never enter it. */
export function buildAiopsContext(view: AiopsView): NpilotAIOpsContext {
  const lanes: Record<string, NpilotAIOpsLane> = {};
  for (const lane of view.lanes.slice(0, MAX_LANES)) {
    lanes[lane.lane] = {
      available: lane.available,
      model: lane.model,
      device: lane.device,
      backend: lane.backend ?? lane.provider,
      detail: lane.detail,
    };
  }
  return {
    schema: 'nai.lusi.aiops.context.v1',
    product: 'lusi',
    version: view.version,
    state: view.state,
    lanes,
    discoveryPath: view.discoveryPath,
    sampledAt: view.sampledAt,
    diagnosis: view.diagnosis
      .slice(0, MAX_DIAGNOSIS)
      .map((entry) => bounded(entry, MAX_DIAGNOSIS_CHARS))
      .filter((entry): entry is string => entry !== null),
  };
}

const INTENT_INSTRUCTIONS: Record<NpilotAIOpsIntent, string> = {
  diagnose:
    'Diagnose the LUSI models/v1 gateway using only the attached nai.lusi.aiops.context.v1 facts. Do not invent lanes, models, devices, versions or timestamps. For every lane marked unavailable, stale or unknown give one observed fact and the most likely root cause. Explain TTS_RUNTIME_MISSING, missing model/config, stale discovery and absent/unknown lanes explicitly. Separate observation from hypothesis and say when evidence is insufficient. Do not execute repairs, install packages or request secrets.',
  plan:
    'Produce a bounded repair plan for the non-ready LUSI lanes using only the attached nai.lusi.aiops.context.v1 facts. Keep the plan ordered and minimal. For each step state: target lane, precondition, exact verification command or observable, expected evidence, rollback, and whether it needs a model download, pip/venv change, config edit or native engine approval. Preserve loopback-only and no-silent-cloud rules. Do not execute anything; the Lattice dashboard cannot run shell, pip or config mutations.',
  apply:
    'Apply only the approved repair for the non-ready LUSI lanes through the N-Pilot host execution boundary, using only the attached nai.lusi.aiops.context.v1 facts. Before each mutation state the exact target and request operator approval; never edit config, install packages or run shell from the Lattice dashboard. Verify each step with the lane observable or /v1/models, stop on the first failure, and return an executionId with per-step evidence. If approval or capability is missing, return unavailable instead of claiming success.',
};

/** Bounded by construction; the cap is enforced again defensively. */
export function buildAiopsPrompt(intent: NpilotAIOpsIntent, view: AiopsView): string {
  const lanes =
    view.lanes.length === 0
      ? 'none published'
      : view.lanes.map((lane) => `${lane.lane}=${lane.state}`).join(', ');
  const nonReady = view.lanes
    .filter((lane) => lane.state !== 'ready')
    .map((lane) => lane.lane);
  const apis =
    view.apis.length === 0
      ? 'not reported'
      : view.apis
          .slice(0, 8)
          .map((api) => `${api.method} ${api.path}`)
          .join(', ');
  const summary = [
    'Observed:',
    `product=lusi; engine=${view.state};`,
    `version=${view.version ?? 'not reported'};`,
    `endpoint=${view.baseUrl ?? 'not reported'};`,
    `port=${view.port ?? 'not reported'};`,
    `apiVersion=${view.apiVersion ?? 'not reported'};`,
    `apis=[${apis}];`,
    `lanes=[${lanes}];`,
    `nonReady=[${nonReady.length === 0 ? 'none' : nonReady.join(', ')}];`,
    `discovery=${view.discoveryPath ?? 'not reported'}.`,
  ].join(' ');
  const prompt = `${INTENT_INSTRUCTIONS[intent]}\n\n${summary}`;
  return prompt.length <= NPILOT_AIOPS_PROMPT_LIMIT
    ? prompt
    : prompt.slice(0, NPILOT_AIOPS_PROMPT_LIMIT);
}
