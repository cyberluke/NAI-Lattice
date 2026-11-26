import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import hostPanelSource from '../src/modules/host/HostPanel.vue?raw';
import HostPanel from '../src/modules/host/HostPanel.vue';

const GENERATED_AT = 1_764_000_000_000;

const NVIDIA = {
  id: 'nvidia0',
  vendor: 'nvidia',
  source: 'nvidia-smi',
  backend: 'nvidia-smi',
  name: 'NVIDIA GeForce RTX 4090',
  utilizationPct: 5,
  memoryUsedBytes: 2_807_037_952,
  memoryTotalBytes: 24_142_446_592,
  memoryKind: 'dedicated',
  temperatureC: 54,
  driverVersion: '32.0.16.2140',
  status: null,
  identityMapping: 'unique',
  identityMappingReason: null,
  sampledAt: GENERATED_AT,
  detail: null,
  availability: {
    utilizationPct: { state: 'measured', source: 'nvidia-smi', reason: null },
    memory: { state: 'measured', source: 'nvidia-smi', reason: null },
    temperature: { state: 'measured', source: 'nvidia-smi', reason: null },
    driver: { state: 'measured', source: 'windows-inventory', reason: null },
  },
};

const INTEL = {
  id: 'intel0',
  vendor: 'intel',
  source: 'pdh+dxgi',
  backend: 'windows-pdh+dxgi+level-zero',
  name: 'Intel(R) Graphics',
  utilizationPct: 37.5,
  memoryUsedBytes: 4_884_463_616,
  memoryTotalBytes: 109_326_909_440,
  memoryCapacityBytes: 109_326_909_440,
  memoryCapacitySource: 'dxgi-shared-capacity',
  memoryCapacityScope: 'adapter',
  memoryUsedScope: 'system-wide',
  memoryBudgetBytes: 108_521_603_072,
  memoryBudgetUsageBytes: 0,
  memoryBudgetSegment: 'local-unified',
  memoryBudgetSource: 'dxgi-query-video-memory-info:calling-process',
  memoryBudgetScope: 'calling-process',
  memoryBudgetProcessId: 32324,
  memoryBudgetProcessName: 'nai-fabric-host.exe',
  memoryKind: 'shared',
  dedicatedMemoryUsedBytes: 0,
  dedicatedMemoryTotalBytes: 134_217_728,
  sharedMemoryUsedBytes: 4_884_463_616,
  sharedMemoryTotalBytes: 109_326_909_440,
  sharedMemoryBudgetBytes: 108_521_603_072,
  temperatureC: null,
  driverVersion: '32.0.101.8991',
  status: 'OK',
  pnpDeviceId: 'PCI\\VEN_8086&DEV_7D67&SUBSYS_88EF1043&REV_06\\3&11583659&0&10',
  persistentId: 'PCI\\VEN_8086&DEV_7D67&SUBSYS_88EF1043&REV_06\\3&11583659&0&10',
  identityMapping: 'unique',
  identityMappingReason: null,
  architectureFamily: 'Arrow Lake-S',
  architectureCode: 'ARLS',
  architectureSource: 'Intel display driver INF (oem6.inf) section ARLS_IG',
  sampledAt: GENERATED_AT,
  detail: 'temperature: Level Zero Sysman exposed 0 temperature sensors for this Intel GPU',
  availability: {
    utilizationPct: { state: 'measured', source: 'pdh-gpu-engine', reason: null },
    memory: { state: 'measured', source: 'pdh-gpu-adapter-memory+dxgi', reason: null },
    memoryCapacity: { state: 'measured', source: 'dxgi-shared-capacity', reason: null },
    memoryBudget: { state: 'measured', source: 'dxgi-query-video-memory-info', reason: null },
    temperature: {
      state: 'unavailable',
      source: 'level-zero-sysman',
      reason: 'Level Zero Sysman exposed 0 temperature sensors for this Intel GPU',
    },
    driver: { state: 'measured', source: 'windows-inventory', reason: null },
    architecture: { state: 'measured', source: 'intel-display-inf', reason: null },
    identity: { state: 'measured', source: 'windows-pnp', reason: null },
  },
};

const INTEL_GAP = {
  id: 'intel-gap',
  vendor: 'intel',
  source: 'windows',
  backend: 'windows-inventory',
  name: 'Intel(R) Graphics',
  utilizationPct: null,
  memoryUsedBytes: null,
  memoryTotalBytes: null,
  memoryKind: null,
  temperatureC: null,
  driverVersion: null,
  status: 'OK',
  sampledAt: GENERATED_AT,
  detail: null,
  availability: {},
};

const NPU = {
  id: 'npu-0',
  vendor: 'intel',
  name: 'Intel(R) AI Boost',
  source: 'pnp+pdh',
  backend: 'windows-pdh+openvino-process',
  status: 'OK',
  luid: 'luid_0x00000000_0x0001fddb',
  pnpDeviceId: 'PCI\\VEN_8086&DEV_AD1D&SUBSYS_88EF1043&REV_01\\3&11583659&0&58',
  persistentId: 'PCI\\VEN_8086&DEV_AD1D&SUBSYS_88EF1043&REV_01\\3&11583659&0&58',
  utilizationPct: 55.1,
  memoryUsedBytes: 1_685_561_344,
  memoryTotalBytes: null,
  memoryCapacityBytes: null,
  memoryCapacitySource: 'unavailable',
  memoryCapacityScope: 'unavailable',
  memoryUsedScope: 'system-wide',
  memoryBudgetBytes: null,
  memoryBudgetSegment: null,
  memoryBudgetSource: 'unavailable',
  memoryBudgetScope: null,
  memoryBudgetProcessId: null,
  memoryBudgetProcessName: null,
  memoryKind: 'shared',
  driverVersion: '32.0.100.5540',
  firmwareVersion: null,
  firmwareImages: ['npu27_firmware.bin'],
  runtimeVersion: '2026.4.1.22982',
  runtimePluginVersion: '2026.4.1.22982',
  runtimeSource: 'PID 25648 loaded C:\\Program Files\\WindowsApps\\OpenVINO\\ExecutionProvider\\openvino.dll',
  compilerVersion: '2026.4.0.1',
  compilerLoaderVersion: '2026.4.0.1',
  compilerSource: 'Intel NPU driver package (openvino_intel_npu_compiler.dll)',
  installedCompilerVersion: '2026.4.0.1',
  installedCompilerLoaderVersion: '2026.4.0.1',
  installedCompilerSource: 'Intel NPU driver package (openvino_intel_npu_compiler.dll)',
  loadedCompilerVersion: '2026.4.0.1',
  loadedCompilerLoaderVersion: '2026.4.0.1',
  loadedCompilerSource: 'PID 25648 loaded C:\\Windows\\System32\\DriverStore\\FileRepository\\npu.inf_amd64_597e96d1fdad31a4\\openvino_intel_npu_compiler.dll',
  modelCompilerProvenanceOwner: 'lusi-execution-telemetry',
  modelCompilerType: null,
  modelCompilerVersion: null,
  modelCompilerDriverVersion: null,
  modelCompilerSource: null,
  identityMapping: 'unique',
  identityMappingReason: null,
  sampledAt: GENERATED_AT,
  detail: null,
  availability: {
    utilizationPct: { state: 'measured', source: 'pdh-gpu-engine:neural', reason: null },
    memory: {
      state: 'partial',
      source: 'pdh-gpu-adapter-memory',
      reason: 'NPU memory total is not exposed by Windows; used bytes are measured through PDH GPU Adapter Memory',
    },
    memoryCapacity: {
      state: 'unavailable',
      source: 'windows-pnp',
      reason: 'NPU memory capacity is not exposed by Windows adapter-memory counters',
    },
    memoryBudget: {
      state: 'unavailable',
      source: 'dxgi-query-video-memory-info',
      reason: 'NPU has no DXGI/WDDM memory segment or budget exposed to this host',
    },
    driver: { state: 'measured', source: 'windows-pnp', reason: null },
    runtime: { state: 'measured', source: 'openvino-process', reason: null },
    compiler: { state: 'measured', source: 'intel-npu-driver-installed', reason: null },
    compilerInstalled: { state: 'measured', source: 'intel-npu-driver', reason: null },
    compilerLoaded: { state: 'measured', source: 'openvino-process', reason: null },
    compilerModel: {
      state: 'unavailable',
      source: 'openvino-compiled-model',
      reason: 'model-specific NPU compiler provenance is owned by LUSI execution telemetry; the host does not instrument inference',
    },
    firmware: {
      state: 'unavailable',
      source: 'windows-pnp',
      reason: 'Windows PnP does not publish an NPU firmware version; the active driver package ships firmware images',
    },
    sample: { state: 'measured', source: 'host-clock', reason: null },
  },
};

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function payload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 1,
    generatedAt: GENERATED_AT,
    source: 'nvidia-smi+windows',
    cpu: { utilizationPct: 12.5 },
    memory: { totalBytes: 68_559_708_160, availableBytes: 41_234_567_890 },
    gpu: NVIDIA,
    gpus: [NVIDIA, INTEL],
    npu: NPU,
    ...overrides,
  };
}

function stubPayload(body: Record<string, unknown>): void {
  vi.stubGlobal('fetch', async () => jsonResponse(body));
}

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('HostPanel multi-device rendering', () => {
  it('renders Intel GPU and Intel NPU as first-class measured devices', async () => {
    stubPayload(payload());
    const wrapper = mount(HostPanel, { attachTo: document.body });
    await flushPromises();

    const nvidia = wrapper.find('[data-device-id="nvidia0"]');
    const intel = wrapper.find('[data-device-id="intel0"]');
    const npu = wrapper.find('.device-block--npu');
    expect(nvidia.exists()).toBe(true);
    expect(intel.exists()).toBe(true);
    expect(npu.exists()).toBe(true);

    expect(nvidia.text()).toContain('NVIDIA GeForce RTX 4090');
    expect(nvidia.text()).toContain('5.0%');
    expect(nvidia.text()).toContain('54 °C');
    expect(nvidia.findAll('.metric-card')).toHaveLength(3);

    expect(intel.text()).toContain('Intel(R) Graphics');
    expect(intel.text()).toContain('38%');
    expect(intel.text()).toContain('4.55 GiB');
    expect(intel.text()).toContain('shared memory (system-wide)');
    expect(intel.text()).toContain('process budget');
    expect(intel.text()).toContain('PID 32324');
    expect(intel.text()).toContain('process usage');
    expect(intel.text()).toContain('32.0.101.8991');
    expect(intel.text()).toContain('Arrow Lake-S');
    expect(intel.text()).toContain('VEN_8086&DEV_7D67');
    expect(intel.text()).toContain('memory budget');
    expect(intel.text()).toContain('101 GiB');
    expect(intel.findAll('.metric-card')).toHaveLength(2);
    expect(intel.text()).not.toContain('0%');
    expect(intel.find('.device-gaps').text()).toContain('Level Zero Sysman exposed 0 temperature sensors');

    expect(npu.text()).toContain('Intel(R) AI Boost');
    expect(npu.text()).toContain('system-wide');
    expect(npu.text()).toContain('55%');
    expect(npu.text()).toContain('1.57 GiB');
    expect(npu.text()).toContain('installed compiler');
    expect(npu.text()).toContain('loaded compiler');
    expect(npu.text()).toContain('model compiler');
    expect(npu.text()).toContain('2026.4.0.1');
    expect(npu.text()).toContain('runtime');
    expect(npu.text()).toContain('2026.4.1.22982');
    expect(npu.text()).toContain('32.0.100.5540');
    expect(npu.text()).toContain('firmware');
    expect(npu.text()).toContain('does not publish an NPU firmware version');
    expect(npu.text()).toContain('owned by LUSI execution telemetry');
    expect(npu.text()).toContain('installed compiler source');
    expect(npu.findAll('.metric-card')).toHaveLength(2);

    expect(wrapper.find('.source-chip').text()).toContain('source nvidia-smi+windows');
    expect(wrapper.text()).toContain('2 adapters');
    wrapper.unmount();
  });

  it('preserves an ambiguous adapter identity instead of assigning one', async () => {
    const ambiguous = {
      ...INTEL,
      id: 'ambiguous0',
      pnpDeviceId: null,
      persistentId: null,
      driverVersion: null,
      architectureFamily: null,
      architectureCode: null,
      architectureSource: null,
      identityMapping: 'ambiguous',
      identityMappingReason:
        '2 DXGI adapter(s) and 2 PNP device(s) share PCI identity 8086:7D67:88EF1043:06; DXGI exposes no stable per-device serial, so no persistent identity is assigned by enumeration order',
      availability: {
        ...INTEL.availability,
        driver: {
          state: 'unavailable',
          source: 'windows-inventory:unique-pnp',
          reason:
            '2 DXGI adapter(s) and 2 PNP device(s) share PCI identity 8086:7D67:88EF1043:06; no driver identity is assigned by enumeration order',
        },
        architecture: {
          state: 'unavailable',
          source: 'intel-display-inf',
          reason:
            '2 DXGI adapter(s) and 2 PNP device(s) share PCI identity 8086:7D67:88EF1043:06; no architecture identity is assigned by enumeration order',
        },
        identity: {
          state: 'unavailable',
          source: 'windows-pnp:unique',
          reason:
            '2 DXGI adapter(s) and 2 PNP device(s) share PCI identity 8086:7D67:88EF1043:06; no persistent identity is assigned by enumeration order',
        },
      },
    };
    stubPayload(payload({ gpus: [ambiguous], gpu: null, npu: null }));
    const wrapper = mount(HostPanel, { attachTo: document.body });
    await flushPromises();

    const device = wrapper.find('[data-device-id="ambiguous0"]');
    expect(device.exists()).toBe(true);
    expect(device.text()).toContain('ambiguous');
    expect(device.text()).toContain('share PCI identity');
    expect(device.text()).toContain('38%');
    expect(device.text()).toContain('shared memory (system-wide)');
    expect(device.text()).not.toContain('VEN_8086&DEV_7D67');
    expect(device.find('.device-gaps').text()).toContain('no persistent identity');
    wrapper.unmount();
  });

  it('renders only the cards whose real measurements exist', async () => {
    stubPayload(
      payload({
        gpus: [
          {
            ...INTEL,
            id: 'partial0',
            name: 'Partial adapter',
            utilizationPct: null,
            memoryUsedBytes: 8_589_934_592,
            memoryTotalBytes: 17_179_869_184,
            temperatureC: 41,
            detail: null,
            availability: {
              utilizationPct: {
                state: 'unavailable',
                source: 'pdh-gpu-engine',
                reason: 'PDH GPU Engine exposed no utilization instance for this adapter',
              },
              memory: { state: 'measured', source: 'pdh-gpu-adapter-memory+dxgi', reason: null },
              temperature: { state: 'measured', source: 'level-zero-sysman', reason: null },
            },
          },
        ],
        gpu: null,
        npu: null,
      }),
    );
    const wrapper = mount(HostPanel, { attachTo: document.body });
    await flushPromises();

    const device = wrapper.find('[data-device-id="partial0"]');
    expect(device.exists()).toBe(true);
    const labels = device
      .findAll('.metric-label')
      .map((label) => label.text().toLowerCase());
    expect(labels).toEqual(['shared memory (system-wide)', 'temperature']);
    expect(device.find('.metric-card').text()).not.toContain('0 B');
    expect(device.find('.device-gaps').text()).toContain('no utilization instance');
    wrapper.unmount();
  });

  it('falls back to the legacy gpu field when the host sends no device list', async () => {
    stubPayload({
      schema: 1,
      generatedAt: GENERATED_AT,
      source: 'nvidia-smi',
      cpu: { utilizationPct: 10 },
      memory: null,
      gpu: NVIDIA,
      npu: null,
    });
    const wrapper = mount(HostPanel, { attachTo: document.body });
    await flushPromises();

    const devices = wrapper.findAll('.device-block');
    expect(devices).toHaveLength(1);
    expect(devices[0].text()).toContain('NVIDIA GeForce RTX 4090');
    expect(devices[0].text()).toContain('nvidia-smi');
    wrapper.unmount();
  });

  it('falls back to a real legacy gpu when the device list is empty', async () => {
    stubPayload(payload({ gpus: [], gpu: NVIDIA, npu: null }));
    const wrapper = mount(HostPanel, { attachTo: document.body });
    await flushPromises();

    const devices = wrapper.findAll('.device-block');
    expect(devices).toHaveLength(1);
    expect(devices[0].text()).toContain('NVIDIA GeForce RTX 4090');
    wrapper.unmount();
  });

  it('never invents values for a device whose metrics are all null', async () => {
    stubPayload(
      payload({ gpus: [INTEL_GAP], gpu: null, npu: null }),
    );
    const wrapper = mount(HostPanel, { attachTo: document.body });
    await flushPromises();

    const intel = wrapper.find('[data-device-id="intel-gap"]');
    expect(intel.text()).toContain('No GPU utilization, memory or temperature was measured');
    expect(intel.text()).toContain('not exposed by this host API');
    expect(intel.text()).not.toContain('0%');
    expect(intel.text()).not.toContain('0 B');
    expect(wrapper.findAll('.device-block--npu')).toHaveLength(0);
    wrapper.unmount();
  });
});

describe('HostPanel scroll contract', () => {
  it('makes the host column a real vertical scroller above the chart', () => {
    const block = hostPanelSource.slice(
      hostPanelSource.indexOf('.host-scroll {'),
      hostPanelSource.indexOf('}', hostPanelSource.indexOf('.host-scroll {')) + 1,
    );
    expect(block).toContain('min-height: 0');
    expect(block).toContain('overflow-y: auto');
    expect(block).toContain('flex: 1 1 auto');
  });
});
