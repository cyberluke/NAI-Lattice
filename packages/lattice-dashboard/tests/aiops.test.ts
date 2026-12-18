import { describe, expect, it, vi } from 'vitest';
import { ExtensionCatalog } from '../src/extensions/catalog';
import { parseHostMetrics } from '../src/host/host-metrics';
import {
  buildAiopsContext,
  buildAiopsPrompt,
  buildAiopsView,
  detailDiagnosis,
} from '../src/modules/aiops/aiops';
import { builtinManifest } from '../src/modules/manifests';
import { MODULE_COMPONENTS } from '../src/shell/registry';
import { MODULE_TITLES, MODULE_TYPES } from '../src/workspace/schema';
import {
  NPILOT_AIOPS_CONTEXT_BYTES,
  NPILOT_AIOPS_PROMPT_LIMIT,
  getNpilotBridge,
  type NpilotAIOpsRequest,
} from '../src/npilot/bridge';

const SAMPLED_AT = 1_764_000_000_000;

const LIVE_LUSI = {
  state: 'live',
  protocol: 'models/v1',
  product: 'lusi',
  version: '0.4.0',
  port: 27130,
  apiVersion: '1',
  instanceId: 'd98d287bb89f45f684536b944a649a4f',
  pid: 4648,
  contractHash: 'a'.repeat(64),
  baseUrl: 'http://127.0.0.1:27130',
  modelsUrl: 'http://127.0.0.1:27130/v1/models',
  apis: [
    {
      method: 'GET',
      path: '/v1/models',
      description: 'Model catalog and liveness probe used by Lattice',
      source: 'lattice.host-metrics',
    },
    {
      method: 'POST',
      path: '/v1/audio/diarizations',
      description: 'Speaker diarization',
      source: 'lusi.models.json',
    },
  ],
  ollamaCompat: {
    available: true,
    baseUrl: 'http://127.0.0.1:11434',
    model: 'lusi-aion:latest',
  },
  startedAt: '2026-11-26T23:39:16Z',
  source: 'lusi.models/v1',
  discoveryPath: 'C:\\Users\\test\\AppData\\Local\\LUSI\\ModelsGateway\\models.json',
  sampledAt: SAMPLED_AT,
  reason: null,
  token: 'must-not-surface',
  capabilities: {
    chat: {
      available: true,
      provider: 'aion-instruct-preview',
      model: 'muffinformer_large',
      device: 'NPU',
    },
    stt: {
      available: true,
      backend: 'openvino',
      model: 'whisper-large-v3-turbo',
      device: 'NPU',
    },
    tts: {
      available: false,
      backend: 'supertonic',
      model: 'supertonic-3',
      device: 'CPU',
      detail: "TTS_RUNTIME_MISSING: python package 'supertonic' is not installed",
    },
    vision: {
      available: null,
      backend: 'florence2-onnx',
      model: 'florence-2-base-int8',
      device: 'CPU',
    },
  },
  npuModels: [],
  availability: {},
};

function metricsFor(lusi: Record<string, unknown> | null) {
  return parseHostMetrics({
    schema: 1,
    generatedAt: SAMPLED_AT,
    source: 'lusi.models/v1',
    cpu: null,
    memory: null,
    gpu: null,
    gpus: [],
    npu: null,
    lusi,
  });
}

describe('LUSI AIOps view', () => {
  it('keeps the legacy builtin type for saved layouts but hides it from the catalog', () => {
    expect(MODULE_TYPES).toContain('lusi-aiops');
    expect(MODULE_TITLES['lusi-aiops']).toBe('LUSI AIOps');
    expect(MODULE_COMPONENTS['lusi-aiops']).toBeDefined();
    expect(builtinManifest('lusi-aiops').id).toBe('nai.lattice.lusi-aiops');
    expect(builtinManifest('lusi-aiops').description).toContain('models/v1');
    const descriptor = new ExtensionCatalog()
      .builtins.value.find((module) => module.moduleType === 'lusi-aiops');
    expect(descriptor).toBeUndefined();
  });

  it('keeps an absent LUSI block unknown instead of healthy', () => {
    const view = buildAiopsView(metricsFor(null).lusi);
    expect(view.present).toBe(false);
    expect(view.state).toBe('unknown');
    expect(view.lanes).toEqual([]);
    expect(view.diagnosis[0]).toContain('absent from host metrics');
    expect(view.diagnosis[0]).toContain('unknown, not healthy');
  });

  it('classifies ready, unavailable, unknown and absent lanes honestly', () => {
    const view = buildAiopsView(metricsFor(LIVE_LUSI).lusi);
    expect(view.present).toBe(true);
    expect(view.state).toBe('live');
    expect(view.baseUrl).toBe('http://127.0.0.1:27130');
    expect(view.port).toBe(27130);
    expect(view.apiVersion).toBe('1');
    expect(view.apis.map((api) => `${api.method} ${api.path}`)).toEqual([
      'GET /v1/models',
      'POST /v1/audio/diarizations',
    ]);
    expect(view.ollamaCompat?.baseUrl).toBe('http://127.0.0.1:11434');
    expect(view.diagnosis.join('\n')).toContain('http://127.0.0.1:27130');
    expect(view.lanes.map((lane) => lane.lane)).toEqual(['chat', 'stt', 'tts', 'vision']);
    expect(view.lanes.find((lane) => lane.lane === 'chat')?.state).toBe('ready');
    expect(view.lanes.find((lane) => lane.lane === 'tts')?.state).toBe('unavailable');
    expect(view.lanes.find((lane) => lane.lane === 'vision')?.state).toBe('unknown');
    expect(view.nonReady).toBe(2);

    const ttsReason = view.lanes.find((lane) => lane.lane === 'tts')?.reason ?? '';
    expect(ttsReason).toContain('TTS_RUNTIME_MISSING');
    expect(ttsReason).toContain('runtime is not installed');
    expect(view.diagnosis.join('\n')).toContain('TTS_RUNTIME_MISSING');
    expect(view.diagnosis.join('\n')).toContain('rerank: lane absent');
    expect(view.diagnosis.join('\n')).toContain('availability not published: vision');
  });

  it('treats every lane as stale when the engine is not live', () => {
    const view = buildAiopsView(
      metricsFor({
        ...LIVE_LUSI,
        state: 'unreachable',
        reason: 'LUSI gateway discovery is stale or unreachable at loopback port 27130',
      }).lusi,
    );
    expect(view.lanes.every((lane) => lane.state === 'stale')).toBe(true);
    expect(view.diagnosis.join('\n')).toContain('stale or unreachable');
  });

  it('does not invent an expected lane when the engine published none', () => {
    const view = buildAiopsView(
      metricsFor({ ...LIVE_LUSI, capabilities: {}, npuModels: [] }).lusi,
    );
    expect(view.lanes).toEqual([]);
    expect(view.diagnosis.join('\n')).toContain('published no capability lane');
  });

  it('explains missing model/config and runtime codes', () => {
    expect(detailDiagnosis('embeddings', 'RETRIEVAL_MODELS_MISSING: IR absent')).toContain(
      'model/config missing',
    );
    expect(detailDiagnosis('chat', 'CHAT_MODEL_UNCONFIGURED')).toContain('model config missing');
    expect(detailDiagnosis('stt', 'OV_RUNTIME_NOT_FOUND: no interpreter')).toContain(
      'runtime missing',
    );
    expect(detailDiagnosis('ocr', 'LUSI_LANE_UNBUNDLED')).toContain('not a runtime fault');
    expect(detailDiagnosis('beehive', 'BEEHIVE_NOT_RUNNING: provisioned')).toContain(
      'provisioned but not running',
    );
    expect(detailDiagnosis('tts', 'TTS_BUSY')).toContain('transient');
    expect(detailDiagnosis('chat', null)).toBeNull();
  });

  it('diagnoses orchestrator placement fallback, residency, and WDDM WebGPU contention', () => {
    const view = buildAiopsView(
      metricsFor({
        ...LIVE_LUSI,
        orchestrator: {
          schema: 'lusi.orchestrator.overview/v1',
          version: '0.8.40',
          authority: 'lusi.host.kelvin',
          physicalDevices: [
            {
              id: 'dgpu:rtx4090',
              name: 'NVIDIA GeForce RTX 4090',
              class: 'dGPU',
              vendor: 'nvidia',
              vramUsedBytes: 22_000_000_000,
              vramBudgetBytes: 24_000_000_000,
              sharedRamBytes: 0,
              utilizationPct: 88,
              healthGeneration: 2,
              status: 'READY',
              activeWorkloads: 1,
              activeModels: ['chat/aion'],
            },
          ],
          priorityLanes: [
            {
              workload: 'tts.synthesis',
              label: 'TTS Synthesis',
              qos: 'Interactive',
              activeStep: 1,
              activeModel: 'tts/supertonic/supertonic-3',
              activeDevice: 'cpu:host',
              activeBackend: 'onnxruntime',
              activeProvider: 'CPUExecutionProvider',
              steps: [
                {
                  index: 0,
                  device: 'dgpu:rtx4090',
                  deviceClass: 'dGPU',
                  backend: 'onnxruntime',
                  provider: 'CUDAExecutionProvider',
                  status: 'unavailable',
                  reason: 'WDDM contention guard',
                },
                {
                  index: 1,
                  device: 'cpu:host',
                  deviceClass: 'CPU',
                  backend: 'onnxruntime',
                  provider: 'CPUExecutionProvider',
                  status: 'active',
                  reason: null,
                },
              ],
            },
          ],
          loadedModels: [
            {
              id: 'tts/supertonic/supertonic-3',
              name: 'Supertonic 3',
              workload: 'tts.synthesis',
              residency: 'HOST_CACHED',
              artifact: 'onnx_fp32',
              runtime: 'lusi-exec-supertonic',
              provider: 'CPUExecutionProvider',
              deviceId: 'cpu:host',
              deviceClass: 'CPU',
              memoryBytes: 314572800,
              p50LatencyMs: 120,
              p95LatencyMs: 180,
              rtf: 0.14,
              tokPerSec: 0,
              migrationMode: 'BoundaryResume',
              laneSteps: [],
              details: {},
            },
          ],
          browserEndpoints: [
            {
              client: 'browseros',
              adapterLuid: '0x0:0x1234',
              adapterName: 'NVIDIA GeForce RTX 4090',
              webgpuActive: true,
            },
          ],
        },
      }).lusi,
    );
    const joined = view.orchestratorFindings.join('\n');
    expect(joined).toContain('VRAM pressure');
    expect(joined).toContain('Placement fallback on tts.synthesis');
    expect(joined).toContain('HOST_CACHED');
    expect(joined).toContain('WDDM contention risk: browseros WebGPU is active');
  });
});

describe('LUSI AIOps N-Pilot contract', () => {
  it('builds a small, secret-free context with the required schema', () => {
    const view = buildAiopsView(metricsFor(LIVE_LUSI).lusi);
    const context = buildAiopsContext(view);
    expect(context.schema).toBe('nai.lusi.aiops.context.v1');
    expect(context.product).toBe('lusi');
    expect(context.version).toBe('0.4.0');
    expect(context.state).toBe('live');
    expect(context.discoveryPath).toContain('models.json');
    expect(context.sampledAt).toBe(SAMPLED_AT);
    expect(context.lanes.tts).toMatchObject({
      available: false,
      model: 'supertonic-3',
      device: 'CPU',
      backend: 'supertonic',
    });
    expect(context.lanes.chat.backend).toBe('aion-instruct-preview');
    expect(context.lanes.vision.available).toBeNull();
    expect(context.diagnosis.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(context);
    expect(serialized).not.toContain('must-not-surface');
    expect(new TextEncoder().encode(serialized).byteLength).toBeLessThanOrEqual(
      NPILOT_AIOPS_CONTEXT_BYTES,
    );
  });

  it('bounds every prompt and keeps execution boundaries explicit', () => {
    const view = buildAiopsView(metricsFor(LIVE_LUSI).lusi);
    expect(buildAiopsPrompt('diagnose', view)).toContain('Do not execute repairs');
    expect(buildAiopsPrompt('plan', view)).toContain('Do not execute anything');
    expect(buildAiopsPrompt('apply', view)).toContain('never edit config');
    expect(buildAiopsPrompt('diagnose', view)).toContain('tts=unavailable');
    expect(buildAiopsPrompt('diagnose', view)).toContain('endpoint=http://127.0.0.1:27130');
    expect(buildAiopsPrompt('diagnose', view)).toContain('apiVersion=1');
    expect(buildAiopsPrompt('diagnose', view)).toContain('apis=[GET /v1/models');
    for (const intent of ['diagnose', 'plan', 'apply'] as const) {
      expect(buildAiopsPrompt(intent, view).length).toBeLessThanOrEqual(
        NPILOT_AIOPS_PROMPT_LIMIT,
      );
    }
  });

  it('resolves aiops() while preserving existing bridge methods', async () => {
    const request: NpilotAIOpsRequest = {
      schema: 'nai.npilot.aiops.v1',
      product: 'lusi',
      skill: 'lusi-aiops',
      intent: 'diagnose',
      prompt: 'bounded',
      context: buildAiopsContext(buildAiopsView(metricsFor(LIVE_LUSI).lusi)),
    };
    const aiops = vi.fn(async () => ({
      status: 'accepted',
      executionId: 'exec-aiops-1',
      detail: 'queued',
    }));
    const publishContext = vi.fn();
    const bridge = getNpilotBridge({
      naiNpilot: { version: 1, publishContext, aiops },
    });
    expect(bridge).not.toBeNull();
    expect(bridge?.publishContext).toBeDefined();
    await expect(bridge?.aiops?.(request)).resolves.toEqual({
      status: 'accepted',
      executionId: 'exec-aiops-1',
      detail: 'queued',
    });
    expect(aiops).toHaveBeenCalledWith(request);
  });

  it('turns an invalid aiops result into unavailable, never success', async () => {
    const bridge = getNpilotBridge({
      naiNpilot: { version: 1, aiops: async () => ({ status: 'done' }) },
    });
    const result = await bridge?.aiops?.({
      schema: 'nai.npilot.aiops.v1',
      product: 'lusi',
      skill: 'lusi-aiops',
      intent: 'plan',
      prompt: 'bounded',
      context: buildAiopsContext(buildAiopsView(metricsFor(null).lusi)),
    });
    expect(result).toEqual({
      status: 'unavailable',
      detail: 'N-Pilot bridge returned an invalid AIOps result',
    });
  });

  it('leaves aiops undefined when the host did not expose it', () => {
    const bridge = getNpilotBridge({ naiNpilot: { version: 1 } });
    expect(bridge).not.toBeNull();
    expect(bridge?.aiops).toBeUndefined();
  });
});
