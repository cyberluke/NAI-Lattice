import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import LusiAIOps from '../src/modules/aiops/LusiAIOps.vue';
import type { NpilotAIOpsRequest } from '../src/npilot/bridge';

const SAMPLED_AT = 1_764_000_000_000;

const LUSI = {
  state: 'live',
  protocol: 'models/v1',
  product: 'lusi',
  version: '0.4.0',
  port: 27130,
  startedAt: '2026-11-26T23:39:16Z',
  source: 'lusi.models/v1',
  discoveryPath: 'C:\\Users\\test\\AppData\\Local\\LUSI\\ModelsGateway\\models.json',
  sampledAt: SAMPLED_AT,
  reason: null,
  capabilities: {
    chat: {
      available: true,
      provider: 'aion-instruct-preview',
      model: 'muffinformer_large',
      device: 'NPU',
    },
    stt: {
      available: false,
      backend: 'openvino',
      model: 'whisper-large-v3-turbo',
      device: 'NPU',
      detail: 'OV_RUNTIME_NOT_FOUND: no production interpreter',
    },
    tts: {
      available: false,
      backend: 'supertonic',
      model: 'supertonic-3',
      device: 'CPU',
      detail: "TTS_RUNTIME_MISSING: python package 'supertonic' is not installed",
    },
  },
  npuModels: [],
  availability: {},
};

function hostPayload(lusi: Record<string, unknown> | null): Record<string, unknown> {
  return {
    schema: 1,
    generatedAt: SAMPLED_AT,
    source: 'lusi.models/v1',
    cpu: null,
    memory: null,
    gpu: null,
    gpus: [],
    npu: null,
    lusi,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function stubHost(lusi: Record<string, unknown> | null, status = 200): void {
  vi.stubGlobal('fetch', async () => jsonResponse(hostPayload(lusi), status));
}

async function settle(): Promise<void> {
  await flushPromises();
  await nextTick();
  await flushPromises();
}

function actionButton(wrapper: VueWrapper, label: string) {
  const button = wrapper.findAll('button').find((candidate) => candidate.text() === label);
  if (button === undefined) throw new Error(`button not found: ${label}`);
  return button;
}

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('LUSI AIOps panel', () => {
  it('renders engine facts, lane states and explicit TTS diagnosis', async () => {
    stubHost(LUSI);
    const wrapper = mount(LusiAIOps, { attachTo: document.body });
    await settle();

    expect(wrapper.find('.aiops-panel').exists()).toBe(true);
    expect(wrapper.text()).toContain('lusi aiops');
    expect(wrapper.text()).toContain('0.4.0');
    expect(wrapper.text()).toContain('C:\\Users\\test\\AppData\\Local\\LUSI');
    expect(wrapper.findAll('.lane-row')).toHaveLength(3);
    expect(wrapper.find('.lane-row--ready').text()).toContain('chat');
    expect(wrapper.findAll('.lane-state--unavailable')).toHaveLength(2);
    expect(wrapper.text()).toContain('TTS_RUNTIME_MISSING');
    expect(wrapper.text()).toContain('OV_RUNTIME_NOT_FOUND');
    expect(wrapper.text()).toContain('rerank: lane absent');
    expect(wrapper.text()).toContain('Host & GPU');
    expect(wrapper.find('.lane-table').exists()).toBe(true);
    wrapper.unmount();
  });

  it('prepares a bounded prompt and says the bridge is absent instead of faking success', async () => {
    stubHost(LUSI);
    const wrapper = mount(LusiAIOps, { attachTo: document.body });
    await settle();

    expect(wrapper.find('.bridge-chip').text()).toBe('NOT PRESENT');
    await actionButton(wrapper, 'DIAGNOSE WITH N-PILOT').trigger('click');
    await settle();

    const prompt = wrapper.find<HTMLTextAreaElement>('textarea.prompt').element.value;
    expect(prompt).toContain('Diagnose the LUSI models/v1 gateway');
    expect(prompt).toContain('tts=unavailable');
    expect(prompt).toContain('Do not execute repairs');
    expect(wrapper.text()).toContain('N-Pilot bridge is not installed');
    expect(wrapper.text()).toContain('nothing was sent or executed');
    expect(wrapper.find('.alert--ok').exists()).toBe(false);
    expect(wrapper.text()).toContain('COPY PROMPT');
    expect(wrapper.text()).toContain('COPY REQUEST JSON');
    wrapper.unmount();
  });

  it('sends the exact aiops contract and reports host acceptance without overclaiming', async () => {
    stubHost(LUSI);
    const aiops = vi.fn(async (_request: NpilotAIOpsRequest) => ({
      status: 'accepted' as const,
      executionId: 'exec-aiops-1',
    }));
    vi.stubGlobal('naiNpilot', { version: 1, aiops });

    const wrapper = mount(LusiAIOps, { attachTo: document.body });
    await settle();
    expect(wrapper.find('.bridge-chip').text()).toBe('CONNECTED · v1');
    expect(wrapper.find('.bridge-chip').classes()).toContain('bridge-chip--on');

    await actionButton(wrapper, 'APPLY VIA N-PILOT').trigger('click');
    await settle();

    expect(aiops).toHaveBeenCalledTimes(1);
    const request = aiops.mock.calls[0]?.[0];
    expect(request).toBeDefined();
    expect(request?.schema).toBe('nai.npilot.aiops.v1');
    expect(request?.product).toBe('lusi');
    expect(request?.skill).toBe('lusi-aiops');
    expect(request?.intent).toBe('apply');
    expect(request?.context.schema).toBe('nai.lusi.aiops.context.v1');
    expect(request?.context.lanes.tts.available).toBe(false);
    expect(request?.context.lanes.chat.backend).toBe('aion-instruct-preview');
    expect(request?.prompt.length).toBeLessThanOrEqual(2_000);
    expect(wrapper.text()).toContain('N-Pilot accepted the apply request');
    expect(wrapper.text()).toContain('execution exec-aiops-1');
    expect(wrapper.text()).toContain('not repair evidence');
    wrapper.unmount();
  });

  it('reports unavailable host execution as unavailable', async () => {
    stubHost(LUSI);
    vi.stubGlobal('naiNpilot', {
      version: 1,
      aiops: async () => ({ status: 'unavailable', detail: 'approval required' }),
    });
    const wrapper = mount(LusiAIOps, { attachTo: document.body });
    await settle();

    await actionButton(wrapper, 'PLAN REPAIR').trigger('click');
    await settle();

    expect(wrapper.text()).toContain('N-Pilot unavailable: approval required');
    expect(wrapper.text()).toContain('Nothing was executed from Lattice');
    expect(wrapper.find('.alert--ok').exists()).toBe(false);
    wrapper.unmount();
  });

  it('shows a stale sample when a later refresh fails', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', async () => {
      calls += 1;
      if (calls === 1) return jsonResponse(hostPayload(LUSI));
      throw new Error('network down');
    });
    const wrapper = mount(LusiAIOps, { attachTo: document.body });
    await settle();
    expect(wrapper.text()).toContain('0.4.0');

    await actionButton(wrapper, 'REFRESH').trigger('click');
    await settle();

    expect(wrapper.text()).toContain('host metrics stale');
    expect(wrapper.text()).toContain('0.4.0');
    wrapper.unmount();
  });

  it('says host metrics are not wired on HTTP 404', async () => {
    stubHost(null, 404);
    const wrapper = mount(LusiAIOps, { attachTo: document.body });
    await settle();

    expect(wrapper.text()).toContain('host metrics not wired');
    expect(wrapper.text()).toContain('/lattice/api/host-metrics');
    expect(wrapper.find('.lane-table').exists()).toBe(false);
    wrapper.unmount();
  });

  it('disables APPLY when every published lane is ready', async () => {
    stubHost({
      ...LUSI,
      capabilities: {
        chat: LUSI.capabilities.chat,
      },
    });
    const wrapper = mount(LusiAIOps, { attachTo: document.body });
    await settle();

    const apply = actionButton(wrapper, 'APPLY VIA N-PILOT');
    expect(apply.attributes('disabled')).toBeDefined();
    expect(wrapper.text()).toContain('all published lanes ready');
    wrapper.unmount();
  });
});





