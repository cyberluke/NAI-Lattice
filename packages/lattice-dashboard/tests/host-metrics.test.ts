import { describe, expect, it } from 'vitest';
import {
  HOST_SAMPLE_LIMIT,
  HostMetricsStore,
  appendHostSample,
  buildHostChartOption,
  gpuMemoryPercent,
  memoryUsedPercent,
  parseHostMetrics,
  sampleFromMetrics,
  type HostSample,
} from '../src/host/host-metrics';

const FULL_PAYLOAD = {
  schema: 1,
  generatedAt: 1_764_000_000_000,
  source: 'nvidia-smi',
  cpu: { utilizationPct: 12.5 },
  memory: { totalBytes: 68_559_708_160, availableBytes: 41_234_567_890 },
  gpu: {
    name: 'NVIDIA GeForce RTX 4090',
    utilizationPct: 5,
    memoryUsedBytes: 2_807_037_952,
    memoryTotalBytes: 24_142_446_592,
    temperatureC: 54,
  },
};

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

interface LineSeries {
  name: string;
  data: Array<number | null>;
}

function seriesOf(option: unknown): LineSeries[] {
  return (option as { series: LineSeries[] }).series;
}

describe('host metrics shaping', () => {
  it('keeps real GPU, CPU and memory measurements', () => {
    const metrics = parseHostMetrics(FULL_PAYLOAD);
    expect(metrics.source).toBe('nvidia-smi');
    expect(metrics.generatedAt).toBe(1_764_000_000_000);
    expect(metrics.cpu?.utilizationPct).toBe(12.5);
    expect(metrics.memory?.totalBytes).toBe(68_559_708_160);
    expect(metrics.gpu).toMatchObject(FULL_PAYLOAD.gpu);
    expect(metrics.gpu?.id).toBeNull();
    expect(metrics.gpu?.vendor).toBeNull();
    expect(metrics.gpu?.source).toBeNull();
    expect(metrics.gpu?.detail).toBeNull();
    expect(metrics.gpus).toHaveLength(1);
    expect(metrics.npu).toBeNull();
    expect(gpuMemoryPercent(metrics.gpu)).toBeCloseTo(11.627, 2);
    expect(memoryUsedPercent(metrics.memory)).toBeCloseTo(39.86, 1);
  });

  it('parses the live LUSI models/v1 consumer without exposing a token', () => {
    const metrics = parseHostMetrics({
      ...FULL_PAYLOAD,
      lusi: {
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
        sampledAt: 1_764_000_000_000,
        reason: null,
        token: 'must-not-surface',
        capabilities: {
          chat: {
            available: true,
            provider: 'aion-instruct-preview',
            model: 'muffinformer_large',
            device: 'NPU',
          },
          tts: {
            available: false,
            backend: 'supertonic',
            model: 'supertonic-3',
            device: 'CPU',
            detail: 'TTS_RUNTIME_MISSING',
          },
        },
        npuModels: [
          {
            lane: 'chat',
            available: true,
            model: 'muffinformer_large',
            device: 'NPU',
            provider: 'aion-instruct-preview',
          },
        ],
        availability: {
          gateway: { state: 'measured', source: 'lusi.models/v1', reason: null },
        },
      },
    });
    expect(metrics.lusi?.state).toBe('live');
    expect(metrics.lusi?.port).toBe(27130);
    expect(metrics.lusi?.baseUrl).toBe('http://127.0.0.1:27130');
    expect(metrics.lusi?.modelsUrl).toBe('http://127.0.0.1:27130/v1/models');
    expect(metrics.lusi?.apiVersion).toBe('1');
    expect(metrics.lusi?.pid).toBe(4648);
    expect(metrics.lusi?.apis).toMatchObject([
      { method: 'GET', path: '/v1/models' },
      { method: 'POST', path: '/v1/audio/diarizations' },
    ]);
    expect(metrics.lusi?.ollamaCompat?.baseUrl).toBe('http://127.0.0.1:11434');
    expect(metrics.lusi?.capabilities.chat).toMatchObject({
      available: true,
      model: 'muffinformer_large',
      device: 'NPU',
    });
    expect(metrics.lusi?.npuModels).toHaveLength(1);
    expect(JSON.stringify(metrics.lusi)).not.toContain('must-not-surface');
  });

  it('rejects non-loopback LUSI endpoints instead of trusting them', () => {
    const metrics = parseHostMetrics({
      ...FULL_PAYLOAD,
      lusi: {
        state: 'live',
        protocol: 'models/v1',
        port: 27130,
        baseUrl: 'http://192.168.1.5:27130',
        modelsUrl: 'http://evil.example/v1/models',
        apis: [{ method: 'POST', path: '../secret' }],
        ollamaCompat: { baseUrl: 'https://127.0.0.1:11434', model: 'm' },
      },
    });
    expect(metrics.lusi?.baseUrl).toBeNull();
    expect(metrics.lusi?.modelsUrl).toBeNull();
    expect(metrics.lusi?.apis).toEqual([]);
    expect(metrics.lusi?.ollamaCompat?.baseUrl).toBeNull();
  });

  it('parses first-class Intel GPU/NPU fields and per-metric provenance', () => {
    const metrics = parseHostMetrics({
      schema: 1,
      generatedAt: 1_764_000_000_000,
      source: 'nvidia-smi+windows',
      cpu: { utilizationPct: 10 },
      memory: null,
      gpu: null,
      gpus: [
        {
          id: 'intel0',
          vendor: 'intel',
          source: 'pdh+dxgi',
          backend: 'windows-pdh+dxgi+level-zero',
          name: 'Intel(R) Arc(TM) A770 Graphics',
          utilizationPct: 37.5,
          memoryUsedBytes: 8_589_934_592,
          memoryTotalBytes: 17_179_869_184,
          memoryCapacityBytes: 17_179_869_184,
          memoryCapacitySource: 'dxgi-dedicated-capacity',
          memoryCapacityScope: 'adapter',
          memoryUsedScope: 'system-wide',
          memoryBudgetBytes: 15_032_385_536,
          memoryBudgetSegment: 'local',
          memoryBudgetSource: 'dxgi-query-video-memory-info:calling-process',
          memoryBudgetScope: 'calling-process',
          memoryBudgetProcessId: 32324,
          memoryBudgetProcessName: 'nai-fabric-host.exe',
          memoryKind: 'dedicated',
          driverVersion: '32.0.101.8991',
          pnpDeviceId: 'PCI\\VEN_8086&DEV_56A0&SUBSYS_00000000&REV_08\\3&11583659&0&10',
          persistentId: 'PCI\\VEN_8086&DEV_56A0&SUBSYS_00000000&REV_08\\3&11583659&0&10',
          architectureFamily: 'Intel Arc Alchemist',
          architectureCode: 'DG2',
          architectureSource: 'Intel display driver INF (oem6.inf) section DG2_IG',
          sampledAt: 1_764_000_000_000,
          availability: {
            utilizationPct: { state: 'measured', source: 'pdh-gpu-engine', reason: null },
            memory: { state: 'measured', source: 'pdh-gpu-adapter-memory+dxgi', reason: null },
            temperature: {
              state: 'unavailable',
              source: 'level-zero-sysman',
              reason: 'Level Zero Sysman exposed 0 temperature sensors for this Intel GPU',
            },
          },
        },
      ],
      npu: {
        id: 'npu-0',
        vendor: 'intel',
        name: 'Intel(R) AI Boost',
        source: 'pnp+pdh',
        backend: 'windows-pdh+openvino-process',
        status: 'OK',
        utilizationPct: 55.1,
        memoryUsedBytes: 1_685_561_344,
        memoryUsedScope: 'system-wide',
        memoryTotalBytes: null,
        memoryCapacityBytes: null,
        memoryCapacityScope: 'unavailable',
        memoryBudgetBytes: null,
        memoryBudgetScope: null,
        memoryBudgetProcessId: null,
        memoryBudgetProcessName: null,
        memoryKind: 'shared',
        driverVersion: '32.0.100.5540',
        firmwareVersion: null,
        firmwareImages: ['npu27_firmware.bin'],
        runtimeVersion: '2026.4.1.22982',
        runtimePluginVersion: '2026.4.1.22982',
        runtimeSource: 'PID 25648 loaded openvino.dll',
        compilerVersion: '2026.4.0.1',
        compilerLoaderVersion: '2026.4.0.1',
        compilerSource: 'Intel NPU driver package (openvino_intel_npu_compiler.dll)',
        installedCompilerVersion: '2026.4.0.1',
        installedCompilerLoaderVersion: '2026.4.0.1',
        installedCompilerSource: 'Intel NPU driver package (openvino_intel_npu_compiler.dll)',
        loadedCompilerVersion: '2026.4.0.1',
        loadedCompilerLoaderVersion: '2026.4.0.1',
        loadedCompilerSource: 'PID 25648 loaded openvino_intel_npu_compiler.dll',
        modelCompilerProvenanceOwner: 'lusi-execution-telemetry',
        modelCompilerType: null,
        modelCompilerVersion: null,
        modelCompilerDriverVersion: null,
        modelCompilerSource: null,
        pnpDeviceId: 'PCI\\VEN_8086&DEV_AD1D&SUBSYS_88EF1043&REV_01\\3&11583659&0&58',
        persistentId: 'PCI\\VEN_8086&DEV_AD1D&SUBSYS_88EF1043&REV_01\\3&11583659&0&58',
        sampledAt: 1_764_000_000_000,
        availability: {
          compiler: { state: 'measured', source: 'intel-npu-driver-installed', reason: null },
          compilerInstalled: { state: 'measured', source: 'intel-npu-driver', reason: null },
          compilerLoaded: { state: 'measured', source: 'openvino-process', reason: null },
          compilerModel: {
            state: 'unavailable',
            source: 'openvino-compiled-model',
            reason: 'model-specific NPU compiler provenance is owned by LUSI execution telemetry',
          },
          firmware: {
            state: 'unavailable',
            source: 'windows-pnp',
            reason: 'Windows PnP does not publish an NPU firmware version',
          },
        },
      },
    });
    expect(metrics.gpus).toHaveLength(1);
    expect(metrics.gpus[0].backend).toBe('windows-pdh+dxgi+level-zero');
    expect(metrics.gpus[0].memoryKind).toBe('dedicated');
    expect(metrics.gpus[0].memoryCapacityBytes).toBe(17_179_869_184);
    expect(metrics.gpus[0].memoryCapacityScope).toBe('adapter');
    expect(metrics.gpus[0].memoryUsedScope).toBe('system-wide');
    expect(metrics.gpus[0].memoryBudgetBytes).toBe(15_032_385_536);
    expect(metrics.gpus[0].memoryBudgetSegment).toBe('local');
    expect(metrics.gpus[0].memoryBudgetScope).toBe('calling-process');
    expect(metrics.gpus[0].memoryBudgetProcessId).toBe(32324);
    expect(metrics.gpus[0].memoryBudgetProcessName).toBe('nai-fabric-host.exe');
    expect(metrics.gpus[0].architectureFamily).toBe('Intel Arc Alchemist');
    expect(metrics.gpus[0].architectureCode).toBe('DG2');
    expect(metrics.gpus[0].persistentId).toContain('VEN_8086&DEV_56A0');
    expect(metrics.gpus[0].driverVersion).toBe('32.0.101.8991');
    expect(metrics.gpus[0].availability['temperature']?.state).toBe('unavailable');
    expect(metrics.gpus[0].availability['temperature']?.reason).toContain('0 temperature sensors');
    expect(metrics.npu?.compilerVersion).toBe('2026.4.0.1');
    expect(metrics.npu?.modelCompilerProvenanceOwner).toBe('lusi-execution-telemetry');
    expect(metrics.npu?.installedCompilerVersion).toBe('2026.4.0.1');
    expect(metrics.npu?.loadedCompilerVersion).toBe('2026.4.0.1');
    expect(metrics.npu?.modelCompilerVersion).toBeNull();
    expect(metrics.npu?.runtimeVersion).toBe('2026.4.1.22982');
    expect(metrics.npu?.firmwareImages).toEqual(['npu27_firmware.bin']);
    expect(metrics.npu?.availability['compilerInstalled']?.state).toBe('measured');
    expect(metrics.npu?.availability['compilerLoaded']?.state).toBe('measured');
    expect(metrics.npu?.availability['compilerModel']?.state).toBe('unavailable');
    expect(metrics.npu?.availability['firmware']?.reason).toContain('does not publish');
  });

  it('renders gpu:null and source:none as unknown, never as zero', () => {
    const metrics = parseHostMetrics({
      schema: 1,
      generatedAt: null,
      source: 'none',
      cpu: { utilizationPct: null },
      memory: null,
      gpu: null,
    });
    expect(metrics.source).toBe('none');
    expect(metrics.gpu).toBeNull();
    expect(metrics.memory).toBeNull();
    expect(metrics.cpu?.utilizationPct).toBeNull();
    expect(gpuMemoryPercent(metrics.gpu)).toBeNull();
    expect(memoryUsedPercent(metrics.memory)).toBeNull();
  });

  it('normalizes malformed fields to null and rejects a foreign schema', () => {
    const metrics = parseHostMetrics({
      schema: 1,
      source: '',
      cpu: { utilizationPct: -1 },
      memory: { totalBytes: -5, availableBytes: 'lots' },
      gpu: { name: '', utilizationPct: 'fast', memoryUsedBytes: -1, temperatureC: 'hot' },
    });
    expect(metrics.source).toBe('unknown');
    expect(metrics.cpu?.utilizationPct).toBeNull();
    expect(metrics.memory?.totalBytes).toBeNull();
    expect(metrics.memory?.availableBytes).toBeNull();
    expect(metrics.gpu?.name).toBeNull();
    expect(metrics.gpu?.utilizationPct).toBeNull();
    expect(metrics.gpu?.memoryUsedBytes).toBeNull();
    expect(metrics.gpu?.temperatureC).toBeNull();
    expect(() => parseHostMetrics({ schema: 2 })).toThrow(/unsupported host metrics schema/);
    expect(() => parseHostMetrics(null)).toThrow(/unexpected payload/);
  });

  it('builds a chart from measured samples only', () => {
    const first = sampleFromMetrics(parseHostMetrics(FULL_PAYLOAD), 1_764_000_002_000);
    const second = sampleFromMetrics(
      parseHostMetrics({
        ...FULL_PAYLOAD,
        generatedAt: 1_764_000_004_000,
        cpu: { utilizationPct: 30 },
        gpu: { ...FULL_PAYLOAD.gpu, utilizationPct: null },
      }),
      1_764_000_004_000,
    );
    const option = buildHostChartOption([first, second]);
    expect(option).not.toBeNull();
    const series = seriesOf(option);
    expect(series.map((entry) => entry.name)).toEqual(['cpu %', 'gpu util %', 'gpu memory %']);
    expect(series[0].data).toEqual([12.5, 30]);
    expect(series[1].data).toEqual([5, null]);
    expect(series[2].data[0]).toBeCloseTo(11.627, 2);

    const empty = sampleFromMetrics(
      parseHostMetrics({ schema: 1, source: 'none', cpu: null, memory: null, gpu: null }),
      1_764_000_006_000,
    );
    expect(buildHostChartOption([empty])).toBeNull();
    expect(buildHostChartOption([])).toBeNull();
  });

  it('does not duplicate a cached host sample and caps the history', () => {
    const sample: HostSample = {
      at: 1_764_000_000_000,
      source: 'nvidia-smi',
      cpuPct: 10,
      memoryPct: 25,
      gpuPct: 20,
      gpuMemoryPct: 30,
      gpuTemperatureC: 40,
    };
    const once = appendHostSample([], sample);
    expect(appendHostSample(once, sample)).toBe(once);
    let history: readonly HostSample[] = [];
    for (let index = 0; index < HOST_SAMPLE_LIMIT + 5; index += 1) {
      history = appendHostSample(history, { ...sample, at: sample.at + index * 2000 });
    }
    expect(history).toHaveLength(HOST_SAMPLE_LIMIT);
    expect(history[history.length - 1].at).toBe(sample.at + (HOST_SAMPLE_LIMIT + 4) * 2000);
  });
});

describe('host metrics store', () => {
  it('reports a 404 host as "not wired" without inventing values', async () => {
    const fetchImpl = (async () => jsonResponse({}, 404)) as unknown as typeof fetch;
    const store = new HostMetricsStore({ fetchImpl, now: () => 1000 });
    await store.refresh();
    expect(store.unsupported.value).toBe(true);
    expect(store.metrics.value).toBeNull();
    expect(store.history.value).toEqual([]);
    expect(store.error.value).toBeNull();
    expect(store.stale.value).toBe(false);
    store.dispose();
  });

  it('appends one real sample per successful poll and clears unsupported', async () => {
    const responses = [jsonResponse({}, 404), jsonResponse(FULL_PAYLOAD)];
    let call = 0;
    const fetchImpl = (async () =>
      responses[Math.min(call++, responses.length - 1)]) as unknown as typeof fetch;
    const store = new HostMetricsStore({ fetchImpl, now: () => 1_764_000_000_000 });
    await store.refresh();
    expect(store.unsupported.value).toBe(true);
    await store.refresh();
    expect(store.unsupported.value).toBe(false);
    expect(store.metrics.value?.gpu?.name).toBe('NVIDIA GeForce RTX 4090');
    expect(store.history.value).toHaveLength(1);
    expect(store.history.value[0].gpuPct).toBe(5);
    expect(store.lastFetchedAt.value).toBe(1_764_000_000_000);
    store.dispose();
  });

  it('aborts its in-flight request on dispose', async () => {
    let signal: AbortSignal | null = null;
    const fetchImpl = ((_input: RequestInfo | URL, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        signal = init?.signal ?? null;
        signal?.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        });
      });
    }) as unknown as typeof fetch;
    const store = new HostMetricsStore({ fetchImpl });
    const pending = store.refresh();
    expect(signal).not.toBeNull();
    store.dispose();
    expect((signal as AbortSignal | null)?.aborted).toBe(true);
    await pending;
    expect(store.error.value).toBeNull();
  });

  it('parses LUSI readiness, laneErrors, policy fields, and lusi.orchestrator.overview/v1', () => {
    const parsed = parseHostMetrics({
      ...FULL_PAYLOAD,
      lusi: {
        state: 'live',
        version: '0.8.40',
        port: 27130,
        policyMode: 'local',
        policyVersion: '2026-12',
        readiness: { overall: { ok: true, state: 'ready' } },
        laneErrors: { vision: 'LUSI_LANE_UNBUNDLED' },
        capabilities: {
          tts: {
            available: true,
            model: 'tts/supertonic/supertonic-3',
            device: 'CPU',
            backend: 'onnxruntime',
            provider: 'CPUExecutionProvider',
            policy: 'OpenRAIL-M',
            policyAllowed: true,
            policyReason: 'local mode permits OpenRAIL-M',
          },
        },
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
              vramUsedBytes: 1024,
              vramBudgetBytes: 24576,
              sharedRamBytes: 0,
              utilizationPct: 12,
              healthGeneration: 1,
              status: 'READY',
              activeWorkloads: 1,
              activeModels: ['tts/supertonic/supertonic-3'],
            },
          ],
          priorityLanes: [
            {
              workload: 'tts.synthesis',
              label: 'TTS Synthesis',
              qos: 'Interactive',
              activeStep: 0,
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
                  status: 'standby',
                  reason: 'Pinned to CPU',
                },
              ],
            },
          ],
          loadedModels: [
            {
              id: 'tts/supertonic/supertonic-3',
              name: 'Supertonic 3',
              workload: 'tts.synthesis',
              residency: 'WARM_READY',
              artifact: 'onnx_fp32',
              runtime: 'lusi-exec-supertonic',
              provider: 'CPUExecutionProvider',
              deviceId: 'cpu:host',
              deviceClass: 'CPU',
              memoryBytes: 314572800,
              p50LatencyMs: 120,
              p95LatencyMs: 185,
              rtf: 0.14,
              tokPerSec: 0,
              migrationMode: 'BoundaryResume',
              laneSteps: [
                { slot: 'dGPU CUDA', deviceClass: 'dGPU', backend: 'cuda', state: 'standby', highlighted: false },
                { slot: 'CPU', deviceClass: 'CPU', backend: 'cpu', state: 'active', highlighted: true },
              ],
              details: { dsp: 'Radio Vocal Pro' },
            },
          ],
          browserEndpoints: [
            { client: 'browseros', adapterLuid: '0x0:0x1234', adapterName: 'RTX 4090', webgpuActive: true },
          ],
        },
      },
    });
    expect(parsed.lusi?.policyMode).toBe('local');
    expect(parsed.lusi?.laneErrors?.['vision']).toBe('LUSI_LANE_UNBUNDLED');
    expect(parsed.lusi?.capabilities['tts']?.policyAllowed).toBe(true);
    expect(parsed.lusi?.orchestrator?.schema).toBe('lusi.orchestrator.overview/v1');
    expect(parsed.lusi?.orchestrator?.loadedModels[0]?.laneSteps[1]?.highlighted).toBe(true);
    expect(parsed.lusi?.orchestrator?.browserEndpoints[0]?.webgpuActive).toBe(true);
  });
});
