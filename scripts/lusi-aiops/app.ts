/**
 * LUSI AIOps extension renderer.
 *
 * The package is a self-contained extension: it owns presentation and the
 * bounded request preparation, while the shell owns host metrics and the
 * injected N-Pilot bridge. The pure view model is reused from the dashboard
 * source at build time, so lane classification and prompt bounds cannot drift.
 */
import {
  buildAiopsContext,
  buildAiopsPrompt,
  buildAiopsView,
  type AiopsLaneView,
  type AiopsView,
} from '../../packages/lattice-dashboard/src/modules/aiops/aiops';
import {
  NPILOT_AIOPS_CONTEXT_BYTES,
  type NpilotAIOpsIntent,
  type NpilotAIOpsRequest,
  type NpilotAIOpsResult,
} from '../../packages/lattice-dashboard/src/npilot/bridge';
import type { HostMetrics } from '../../packages/lattice-dashboard/src/host/host-metrics';
import { formatDateTime } from '../../packages/lattice-dashboard/src/ui/format';

interface NaiInitInfo {
  capabilities?: string[];
  moduleName?: string;
  moduleVersion?: string;
}

interface NaiAiopsStatus {
  available: boolean;
  detail: string | null;
}

interface NaiHostMetricsResult {
  metrics: HostMetrics;
  fetchedAt: number;
}

interface NaiApi {
  readonly info: NaiInitInfo | null;
  hostMetrics(): Promise<NaiHostMetricsResult>;
  request?(method: string, params?: unknown, options?: { timeoutMs?: number }): Promise<unknown>;
  aiops: {
    status(): Promise<NaiAiopsStatus>;
    request(request: NpilotAIOpsRequest): Promise<NpilotAIOpsResult>;
  };
  reportState(status: 'ready' | 'degraded', detail?: string): void;
}

declare const NaiModule: {
  create(options: {
    onInit?(info: NaiInitInfo): void;
    onDispose?(): void;
  }): NaiApi;
};

type StatusTone = 'ok' | 'warn' | 'error';

interface PanelStatus {
  tone: StatusTone;
  text: string;
}

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (element === null) throw new Error(`missing element #${id}`);
  return element as T;
}

const els = {
  stateChip: byId<HTMLSpanElement>('state-chip'),
  bridgeChip: byId<HTMLSpanElement>('bridge-chip'),
  fetchNote: byId<HTMLSpanElement>('fetch-note'),
  refresh: byId<HTMLButtonElement>('refresh'),
  stateUnsupported: byId<HTMLDivElement>('state-unsupported'),
  stateError: byId<HTMLDivElement>('state-error'),
  stateErrorText: byId<HTMLSpanElement>('state-error-text'),
  retry: byId<HTMLButtonElement>('retry'),
  stateLoading: byId<HTMLDivElement>('state-loading'),
  stateLoadingText: byId<HTMLSpanElement>('state-loading-text'),
  content: byId<HTMLDivElement>('content'),
  engineProtocol: byId<HTMLSpanElement>('engine-protocol'),
  engineSample: byId<HTMLSpanElement>('engine-sample'),
  factState: byId<HTMLElement>('fact-state'),
  factVersion: byId<HTMLElement>('fact-version'),
  factSample: byId<HTMLElement>('fact-sample'),
  factEndpoint: byId<HTMLElement>('fact-endpoint'),
  factPort: byId<HTMLElement>('fact-port'),
  factApiVersion: byId<HTMLElement>('fact-api-version'),
  factInstance: byId<HTMLElement>('fact-instance'),
  factPid: byId<HTMLElement>('fact-pid'),
  factApisRow: byId<HTMLDivElement>('fact-apis-row'),
  factApis: byId<HTMLElement>('fact-apis'),
  factOllamaRow: byId<HTMLDivElement>('fact-ollama-row'),
  factOllama: byId<HTMLElement>('fact-ollama'),
  factPath: byId<HTMLElement>('fact-path'),
  factReasonRow: byId<HTMLDivElement>('fact-reason-row'),
  factReason: byId<HTMLElement>('fact-reason'),
  engineGap: byId<HTMLParagraphElement>('engine-gap'),
  lanesMeta: byId<HTMLSpanElement>('lanes-meta'),
  lanesEmpty: byId<HTMLParagraphElement>('lanes-empty'),
  laneTableWrap: byId<HTMLDivElement>('lane-table-wrap'),
  laneBody: byId<HTMLTableSectionElement>('lane-body'),
  diagnosisList: byId<HTMLUListElement>('diagnosis-list'),
  orchestratorBlock: document.getElementById('orchestrator-block') as HTMLElement | null,
  orchMeta: document.getElementById('orch-meta') as HTMLSpanElement | null,
  orchFindingsList: document.getElementById('orch-findings-list') as HTMLUListElement | null,
  actionDiagnose: byId<HTMLButtonElement>('action-diagnose'),
  actionPlan: byId<HTMLButtonElement>('action-plan'),
  actionApply: byId<HTMLButtonElement>('action-apply'),
  busyNote: byId<HTMLSpanElement>('busy-note'),
  applyHint: byId<HTMLSpanElement>('apply-hint'),
  bridgeNote: byId<HTMLParagraphElement>('bridge-note'),
  bridgeNoteOn: byId<HTMLSpanElement>('bridge-note-on'),
  bridgeNoteOff: byId<HTMLSpanElement>('bridge-note-off'),
  statusAlert: byId<HTMLParagraphElement>('status-alert'),
  copyError: byId<HTMLParagraphElement>('copy-error'),
  prepared: byId<HTMLDivElement>('prepared'),
  preparedEyebrow: byId<HTMLSpanElement>('prepared-eyebrow'),
  preparedMeta: byId<HTMLSpanElement>('prepared-meta'),
  promptText: byId<HTMLTextAreaElement>('prompt-text'),
  copyPrompt: byId<HTMLButtonElement>('copy-prompt'),
  copyRequest: byId<HTMLButtonElement>('copy-request'),
  contextJson: byId<HTMLPreElement>('context-json'),
};

let nai: NaiApi | null = null;
let declaredCapabilities: string[] = [];
let metrics: HostMetrics | null = null;
let view: AiopsView = buildAiopsView(null);
let error: string | null = null;
let stale = false;
let loading = true;
let unsupported = false;
let fetchedAt: number | null = null;
let aiopsStatus: NaiAiopsStatus = {
  available: false,
  detail: 'N-Pilot bridge status has not been read yet',
};
let status: PanelStatus | null = null;
let copyError: string | null = null;
let prepared: NpilotAIOpsRequest | null = null;
let busy: NpilotAIOpsIntent | null = null;
let telemetryLeaseSummary: string[] = [];

function messageOf(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught);
}

function errorCode(caught: unknown): string | null {
  if (caught === null || typeof caught !== 'object') return null;
  const code = (caught as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

function byteLength(value: string): number {
  return typeof TextEncoder === 'undefined' ? value.length : new TextEncoder().encode(value).length;
}

function bridgeReady(): boolean {
  return aiopsStatus.available && declaredCapabilities.includes('aiops.request');
}

function bridgeLabel(): string {
  if (!aiopsStatus.available) return 'NOT PRESENT';
  if (!declaredCapabilities.includes('aiops.request')) return 'CAPABILITY MISSING';
  return 'CONNECTED · v1';
}

function canApply(): boolean {
  if (metrics === null) return false;
  if (!view.present) return true; // a missing gateway is a repair target
  if (view.state !== 'live') return true; // stale/unreachable/not_running
  return view.nonReady > 0;
}

function applyHint(): string {
  if (metrics === null) return 'waiting for host metrics';
  if (!view.present) return 'engine absent · start/diagnose target';
  if (view.state !== 'live') return `engine state "${view.state}" · repair target`;
  const count = view.nonReady;
  if (count === 0) return 'all published lanes ready · nothing to repair';
  return `${count} lane${count === 1 ? '' : 's'} not ready`;
}

function showPanelState(kind: 'unsupported' | 'error' | 'loading' | 'content'): void {
  els.stateUnsupported.hidden = kind !== 'unsupported';
  els.stateError.hidden = kind !== 'error';
  els.stateLoading.hidden = kind !== 'loading';
  els.content.hidden = kind !== 'content';
}

function renderToolbar(): void {
  const fetchedLabel = formatDateTime(fetchedAt);
  els.stateChip.textContent = view.state;
  els.stateChip.className = `state-chip state-chip--${view.state}`;
  els.stateChip.title = view.reason ?? '';
  els.bridgeChip.textContent = bridgeLabel();
  els.bridgeChip.className = `bridge-chip${bridgeReady() ? ' bridge-chip--on' : ''}`;
  if (stale) {
    els.fetchNote.textContent = `host metrics stale · ${fetchedLabel}`;
    els.fetchNote.className = 'tone--warn';
    els.fetchNote.title = '';
  } else if (error !== null) {
    els.fetchNote.textContent = 'host metrics error';
    els.fetchNote.className = 'tone--bad';
    els.fetchNote.title = error;
  } else {
    els.fetchNote.textContent = `fetched ${fetchedLabel}`;
    els.fetchNote.className = 'panel-meta';
    els.fetchNote.title = '';
  }
  els.refresh.disabled = loading;
}

function renderEngine(): void {
  const sampleLabel = formatDateTime(view.sampledAt);
  els.engineProtocol.textContent = view.protocol ?? 'protocol not reported';
  els.engineSample.textContent = `sample ${sampleLabel}`;
  els.factState.textContent = view.state;
  els.factState.className = view.state === 'live' ? 'tone--ok' : 'tone--warn';
  els.factVersion.textContent = view.version ?? 'not reported';
  els.factSample.textContent = sampleLabel;
  els.factEndpoint.textContent = view.baseUrl ?? 'not reported';
  els.factEndpoint.title = view.baseUrl ?? '';
  els.factPort.textContent = view.port === null ? 'not reported' : String(view.port);
  els.factApiVersion.textContent = view.apiVersion ?? 'not reported';
  els.factInstance.textContent = view.instanceId ?? '—';
  els.factPid.textContent = view.pid === null ? '' : ` · ${view.pid}`;
  els.factApisRow.hidden = view.apis.length === 0;
  els.factApis.replaceChildren();
  for (const api of view.apis) {
    const item = document.createElement('span');
    item.className = 'api-item';
    const code = document.createElement('code');
    code.textContent = `${api.method} ${api.path}`;
    item.append(code);
    if (api.description !== null) {
      const description = document.createElement('span');
      description.className = 'panel-meta';
      description.textContent = api.description;
      item.append(description);
    }
    els.factApis.append(item);
  }
  els.factOllamaRow.hidden = view.ollamaCompat === null;
  if (view.ollamaCompat !== null) {
    els.factOllama.textContent = `${view.ollamaCompat.baseUrl ?? 'not reported'}${
      view.ollamaCompat.model === null ? '' : ` · ${view.ollamaCompat.model}`
    }`;
  }
  els.factPath.textContent = view.discoveryPath ?? 'not reported';
  els.factPath.title = view.discoveryPath ?? '';
  els.factReasonRow.hidden = view.reason === null;
  els.factReason.textContent = view.reason ?? '';
  els.engineGap.hidden = view.present;
}

function cell(text: string | null, className?: string): HTMLTableCellElement {
  const element = document.createElement('td');
  if (className !== undefined) element.className = className;
  element.textContent = text ?? '—';
  return element;
}

function laneDetailText(lane: AiopsLaneView): string {
  if (lane.detail !== null) return lane.detail;
  if (lane.state === 'unavailable') return 'cause not published';
  if (lane.state === 'unknown') return 'availability not published';
  if (lane.state === 'ready' && lane.model === null) return 'model identity not reported';
  if (lane.state === 'stale') return 'engine is not live';
  return '—';
}

function renderLanes(): void {
  els.lanesMeta.textContent = `${view.lanes.length} published · ${view.nonReady} not ready`;
  els.lanesEmpty.hidden = view.lanes.length > 0;
  els.laneTableWrap.hidden = view.lanes.length === 0;
  els.laneBody.replaceChildren();
  for (const lane of view.lanes) {
    const row = document.createElement('tr');
    row.className = `lane-row lane-row--${lane.state}`;
    const name = document.createElement('th');
    name.scope = 'row';
    name.className = 'lane-name';
    name.textContent = lane.lane;
    const state = document.createElement('td');
    const stateChip = document.createElement('span');
    stateChip.className = `lane-state lane-state--${lane.state}`;
    stateChip.textContent = lane.state;
    state.append(stateChip);
    const detail = document.createElement('td');
    detail.className = 'lane-detail';
    detail.title = lane.reason ?? '';
    const detailText = document.createElement('span');
    detailText.className = 'wrap';
    detailText.textContent = laneDetailText(lane);
    detail.append(detailText);
    row.append(
      name,
      state,
      cell(lane.model, 'mono wrap'),
      cell(lane.device, 'mono'),
      cell(lane.backend ?? lane.provider, 'mono wrap'),
      detail,
    );
    els.laneBody.append(row);
  }
}

function renderDiagnosis(): void {
  els.diagnosisList.replaceChildren();
  for (const entry of view.diagnosis) {
    const item = document.createElement('li');
    item.textContent = entry;
    els.diagnosisList.append(item);
  }
  if (els.orchestratorBlock && els.orchFindingsList) {
    const hasOrch = view.orchestrator !== null || telemetryLeaseSummary.length > 0;
    els.orchestratorBlock.hidden = !hasOrch;
    if (hasOrch) {
      if (els.orchMeta) {
        const orch = view.orchestrator;
        els.orchMeta.textContent = orch
          ? `${orch.physicalDevices.length} devices · ${orch.priorityLanes.length} lanes · ${orch.loadedModels.length} models · ${orch.browserEndpoints.length} browser endpoints`
          : 'telemetry lease correlation';
      }
      els.orchFindingsList.replaceChildren();
      const entries = [...view.orchestratorFindings, ...telemetryLeaseSummary];
      if (entries.length === 0 && view.orchestrator) {
        const item = document.createElement('li');
        item.textContent = 'No orchestrator placement fallbacks, residency gaps, or WDDM GPU contention detected.';
        els.orchFindingsList.append(item);
      } else {
        for (const entry of entries) {
          const item = document.createElement('li');
          item.textContent = entry;
          els.orchFindingsList.append(item);
        }
      }
    }
  }
}

function renderActions(): void {
  const canPrepare = metrics !== null;
  els.actionDiagnose.disabled = busy !== null || !canPrepare;
  els.actionPlan.disabled = busy !== null || !canPrepare;
  els.actionApply.disabled = busy !== null || !canPrepare || !canApply();
  els.actionApply.title = applyHint();
  els.busyNote.hidden = busy === null;
  els.busyNote.textContent = busy === null ? '' : `REQUESTING ${busy.toUpperCase()}…`;
  els.applyHint.hidden = busy !== null || canApply();
  els.applyHint.textContent = applyHint();
  const ready = bridgeReady();
  els.bridgeNote.className = `bridge-note${ready ? '' : ' bridge-note--off'}`;
  els.bridgeNoteOn.hidden = !ready;
  els.bridgeNoteOff.hidden = ready;
}

function renderPrepared(): void {
  els.prepared.hidden = prepared === null;
  if (prepared === null) return;
  els.preparedEyebrow.textContent = `PREPARED · ${prepared.intent.toUpperCase()}`;
  els.preparedMeta.textContent = `${Object.keys(prepared.context.lanes).length} lanes · ${
    prepared.context.diagnosis.length
  } diagnosis entries · ${prepared.context.schema}`;
  els.promptText.value = prepared.prompt;
  els.contextJson.textContent = JSON.stringify(prepared.context, null, 2);
}

function renderStatus(): void {
  els.statusAlert.hidden = status === null;
  if (status !== null) {
    els.statusAlert.className = `alert alert--${status.tone}`;
    els.statusAlert.textContent = status.text;
    els.statusAlert.setAttribute('role', status.tone === 'error' ? 'alert' : 'status');
  }
  els.copyError.hidden = copyError === null;
  els.copyError.textContent = copyError ?? '';
}

function render(): void {
  view = buildAiopsView(metrics?.lusi ?? null);
  renderToolbar();
  if (unsupported) {
    showPanelState('unsupported');
  } else if (metrics === null && error !== null) {
    els.stateErrorText.textContent = error;
    showPanelState('error');
  } else if (metrics === null) {
    els.stateLoadingText.textContent = loading
      ? 'Loading LUSI operational state…'
      : 'LUSI operational state is unavailable.';
    showPanelState('loading');
  } else {
    showPanelState('content');
    renderEngine();
    renderLanes();
    renderDiagnosis();
    renderActions();
    renderPrepared();
    renderStatus();
  }
}

async function refresh(): Promise<void> {
  if (nai === null) return;
  loading = true;
  error = null;
  render();
  try {
    if (typeof nai.hostMetrics !== 'function') {
      throw new Error('host metrics method is missing from the extension SDK');
    }
    const result = await nai.hostMetrics();
    metrics = result.metrics;
    fetchedAt = result.fetchedAt;
    stale = false;
    unsupported = false;
    error = null;
    telemetryLeaseSummary = [];
    if (declaredCapabilities.includes('telemetry.read') && typeof nai.request === 'function') {
      try {
        const untilMs = Date.now();
        const sinceMs = untilMs - 15 * 60 * 1000;
        const tel = (await nai.request(
          'telemetry.query',
          { sinceMs, untilMs, filter: { q: 'lease.' }, limit: 40 },
          { timeoutMs: 8000 },
        )) as { records?: Array<Record<string, unknown>> } | null;
        const recs = Array.isArray(tel?.records) ? tel.records : [];
        let acquired = 0;
        let released = 0;
        let latestModel: string | null = null;
        for (const rec of recs) {
          const payload = typeof rec['payload'] === 'string'
            ? (() => { try { return JSON.parse(rec['payload'] as string) as Record<string, unknown>; } catch { return null; } })()
            : (rec['payload'] as Record<string, unknown> | undefined) ?? null;
          if (!payload || payload['source'] !== 'lusi') continue;
          const ev = payload['event'] as Record<string, unknown> | undefined;
          if (!ev) continue;
          const evType = String(ev['eventType'] ?? ev['event_type'] ?? '');
          if (evType === 'lease.acquire') acquired += 1;
          else if (evType === 'lease.release') released += 1;
          const modelId = ev['modelId'] ?? ev['model_id'];
          if (typeof modelId === 'string' && modelId.length > 0) latestModel = modelId;
        }
        if (acquired > 0 || released > 0) {
          telemetryLeaseSummary = [
            `Telemetry leases (15m): ${acquired} acquired, ${released} released${
              latestModel ? ` (latest: ${latestModel})` : ''
            }.`,
          ];
        }
      } catch {
        // Optional telemetry enrichment never fails host-metrics diagnosis.
      }
    }
  } catch (caught) {
    const code = errorCode(caught);
    if (code === 'unsupported') {
      unsupported = true;
      metrics = null;
      fetchedAt = null;
      stale = false;
      error = null;
    } else if (metrics !== null) {
      stale = true;
      error = messageOf(caught);
    } else {
      error = messageOf(caught);
    }
  } finally {
    loading = false;
    render();
    reportExtensionState();
  }
}

function reportExtensionState(): void {
  if (nai === null) return;
  if (error !== null || unsupported) {
    nai.reportState('degraded', error ?? 'host metrics endpoint is not wired');
  } else {
    nai.reportState('ready');
  }
}

async function loadBridgeStatus(): Promise<void> {
  if (nai === null || nai.aiops === undefined) {
    aiopsStatus = {
      available: false,
      detail: 'AIOps API is missing from the extension SDK',
    };
    return;
  }
  try {
    aiopsStatus = await nai.aiops.status();
  } catch (caught) {
    aiopsStatus = { available: false, detail: messageOf(caught) };
  }
  render();
}

async function run(intent: NpilotAIOpsIntent): Promise<void> {
  status = null;
  copyError = null;
  if (metrics === null) {
    status = {
      tone: 'warn',
      text: 'Host metrics are not loaded; no AIOps context was prepared.',
    };
    render();
    return;
  }
  const context = buildAiopsContext(view);
  const contextBytes = byteLength(JSON.stringify(context));
  if (contextBytes > NPILOT_AIOPS_CONTEXT_BYTES) {
    status = {
      tone: 'error',
      text: `AIOps context exceeds the ${NPILOT_AIOPS_CONTEXT_BYTES}-byte bound; nothing was sent.`,
    };
    render();
    return;
  }
  const request: NpilotAIOpsRequest = {
    schema: 'nai.npilot.aiops.v1',
    product: 'lusi',
    skill: 'lusi-aiops',
    intent,
    prompt: buildAiopsPrompt(intent, view),
    context,
  };
  prepared = request;
  if (!bridgeReady()) {
    status = {
      tone: 'warn',
      text: aiopsStatus.available
        ? 'The extension manifest does not declare aiops.request. The bounded request was prepared locally; nothing was sent or executed.'
        : `${aiopsStatus.detail ?? 'N-Pilot bridge is not available'}. The bounded request was prepared locally; nothing was sent or executed.`,
    };
    render();
    return;
  }
  busy = intent;
  render();
  try {
    const result = await nai!.aiops.request(request);
    if (result.status === 'accepted') {
      status = {
        tone: 'ok',
        text: `N-Pilot accepted the ${intent} request${
          result.executionId === undefined ? '' : ` · execution ${result.executionId}`
        }. Evidence must come from the host lane observation, not this acceptance.`,
      };
    } else {
      status = {
        tone: 'warn',
        text: `N-Pilot unavailable: ${result.detail ?? 'no detail supplied'}. Nothing was executed from Lattice.`,
      };
    }
  } catch (caught) {
    status = {
      tone: 'error',
      text: messageOf(caught),
    };
  } finally {
    busy = null;
    render();
  }
}

async function copyText(value: string, label: string): Promise<void> {
  copyError = null;
  try {
    if (typeof navigator === 'undefined' || navigator.clipboard === undefined) {
      throw new Error('clipboard API is unavailable');
    }
    await navigator.clipboard.writeText(value);
    status = { tone: 'ok', text: `${label} copied. No execution was performed.` };
  } catch (caught) {
    copyError = `${messageOf(caught)}; select the text and copy it manually.`;
  }
  render();
}

function onInit(info: NaiInitInfo): void {
  declaredCapabilities = Array.isArray(info.capabilities) ? [...info.capabilities] : [];
  void (async () => {
    await loadBridgeStatus();
    await refresh();
  })();
}

function onDispose(): void {
  nai = null;
}

els.refresh.addEventListener('click', () => {
  void refresh();
});
els.retry.addEventListener('click', () => {
  void refresh();
});
els.actionDiagnose.addEventListener('click', () => {
  void run('diagnose');
});
els.actionPlan.addEventListener('click', () => {
  void run('plan');
});
els.actionApply.addEventListener('click', () => {
  void run('apply');
});
els.copyPrompt.addEventListener('click', () => {
  if (prepared !== null) void copyText(prepared.prompt, 'Prompt');
});
els.copyRequest.addEventListener('click', () => {
  if (prepared !== null) void copyText(JSON.stringify(prepared, null, 2), 'Request JSON');
});

render();
nai = NaiModule.create({ onInit, onDispose });
