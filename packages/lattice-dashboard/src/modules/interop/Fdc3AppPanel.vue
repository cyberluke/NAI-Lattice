<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { APP_CONTEXT_KEY } from '../../app-context';
import { currentDashboardOrigin } from '../../interop/remote-url';
import { isApprovedFdc3App, type ApprovedFdc3App } from '../../interop/fdc3-web/identity';
import { isOriginApproved } from '../../interop/fdc3-web/policy';

const props = defineProps<{
  instanceId?: string;
  fdc3App?: ApprovedFdc3App;
}>();

const context = inject(APP_CONTEXT_KEY);
if (context === undefined) throw new Error('approved FDC3 app context is missing');
const gateway = context.fdc3Gateway ?? null;
const iframe = ref<HTMLIFrameElement | null>(null);
const frameReady = ref(false);
const localError = ref<string | null>(null);

const descriptor = computed<ApprovedFdc3App | null>(() => {
  if (!isApprovedFdc3App(props.fdc3App)) return null;
  if (props.fdc3App.origin === currentDashboardOrigin()) return null;
  return props.fdc3App;
});

const policy = computed(() => {
  if (gateway !== null) gateway.revision.value;
  return gateway?.policy() ?? null;
});
const policyReason = computed(() => {
  if (gateway === null) return 'approved FDC3 gateway is unavailable in this host';
  const current = policy.value;
  if (current === null || !current.available) {
    return current?.reason ?? 'host interop policy is unavailable';
  }
  if (descriptor.value === null) return 'the persisted approved descriptor failed validation';
  if (!isOriginApproved(current, descriptor.value.origin)) {
    return `${descriptor.value.origin} is not in the host approved-origin list`;
  }
  return null;
});

const status = computed(() => {
  if (gateway === null || descriptor.value === null) return null;
  gateway.revision.value;
  return gateway.statusFor(descriptor.value.instanceId);
});

const stateLabel = computed(() => {
  const value = status.value?.state;
  if (value === undefined) return 'WAITING';
  return value.toUpperCase();
});

const stateTone = computed(() => {
  const value = status.value?.state;
  if (value === 'connected') return 'state--ok';
  if (value === 'rejected') return 'state--bad';
  if (value === 'disconnected' || value === 'revoked') return 'state--warn';
  return 'state--pending';
});

function attachFrame(): void {
  const app = descriptor.value;
  if (app === null || gateway === null) return;
  const reason = policyReason.value;
  if (reason !== null) {
    localError.value = reason;
    return;
  }
  const frame = iframe.value?.contentWindow;
  if (frame === null || frame === undefined) {
    localError.value = 'the approved application frame is unavailable';
    return;
  }
  const attached = gateway.attachFrame(app, frame);
  if (attached === null) {
    localError.value = 'the host rejected this approved application instance';
    return;
  }
  localError.value = null;
  frameReady.value = true;
}

function onFrameLoad(): void {
  const app = descriptor.value;
  if (app === null || gateway === null) return;
  gateway.handleFrameLoad(app.instanceId);
}

function onFrameError(): void {
  const app = descriptor.value;
  if (app === null || gateway === null) return;
  localError.value = 'the approved application failed to load (frame policy, publisher restriction or network)';
  gateway.revokeFrame(app.instanceId, iframe.value?.contentWindow ?? null, 'frame_error');
}

onMounted(() => {
  attachFrame();
});

watch(policyReason, (reason) => {
  if (reason === null && !frameReady.value) {
    void nextTick(attachFrame);
  }
});

onBeforeUnmount(() => {
  const app = descriptor.value;
  if (app !== null && gateway !== null) {
    // Identity check: a recreated frame may already own this logical instance.
    gateway.detachFrame(app.instanceId, iframe.value?.contentWindow ?? null);
  }
});
</script>

<template>
  <section
    class="fdc3-app-panel"
    data-fdc3-surface="approved"
    :data-fdc3-app-id="descriptor?.appId ?? ''"
    :data-fdc3-instance-id="descriptor?.instanceId ?? ''"
    :data-fdc3-panel-id="props.instanceId ?? ''"
    :data-fdc3-state="status?.state ?? 'absent'"
    :data-fdc3-generation="status?.generation ?? 0"
    :data-fdc3-channels="status?.channels.join(',') ?? ''"
    :data-fdc3-connected-at="status?.connectedAt ?? ''"
    :data-fdc3-failure="status?.failureClass ?? ''"
  >
    <header class="panel-head">
      <div>
        <span class="eyebrow">APPROVED FDC3 WEB APPLICATION · WCP/DACP</span>
        <h2>{{ descriptor?.title ?? 'Approved FDC3 App' }}</h2>
        <p class="origin mono">{{ descriptor?.origin ?? 'invalid descriptor' }}</p>
      </div>
      <div class="head-actions">
        <span class="chip chip--gateway">FINOS WCP/DACP</span>
        <span class="chip">NO NAI SDK</span>
        <span class="chip">NO NATIVE ACCESS</span>
        <span class="state" :class="stateTone">{{ stateLabel }}</span>
      </div>
    </header>

    <p v-if="localError" class="alert alert--bad" role="alert">{{ localError }}</p>
    <p v-else-if="policyReason" class="alert" role="alert">{{ policyReason }}</p>

    <div v-if="descriptor && policyReason === null" class="frame-wrap">
      <iframe
        ref="iframe"
        :src="frameReady ? descriptor.url : undefined"
        :title="descriptor.title"
        class="remote-frame"
        sandbox="allow-scripts allow-same-origin allow-forms"
        referrerpolicy="no-referrer"
        allow="fullscreen"
        @load="onFrameLoad"
        @error="onFrameError"
      />
    </div>
    <div v-else class="placeholder">
      <span class="eyebrow">APPLICATION NOT STARTED</span>
      <p>{{ policyReason ?? localError ?? 'waiting for the approved frame' }}</p>
    </div>

    <section class="status-grid">
      <div class="status-cell">
        <span class="label">APP ID</span>
        <code class="mono">{{ descriptor?.appId ?? '—' }}</code>
      </div>
      <div class="status-cell">
        <span class="label">INSTANCE</span>
        <code class="mono wrap">{{ descriptor?.instanceId ?? '—' }}</code>
      </div>
      <div class="status-cell">
        <span class="label">GENERATION</span>
        <strong class="mono">{{ status?.generation ?? '—' }}</strong>
      </div>
      <div class="status-cell">
        <span class="label">CHANNELS</span>
        <span class="mono wrap">{{ status?.channels.length ? status.channels.join(', ') : 'not joined' }}</span>
      </div>
      <div class="status-cell">
        <span class="label">CONNECTION</span>
        <span class="mono">{{ status?.connectedAt ?? '—' }}</span>
      </div>
      <div class="status-cell">
        <span class="label">FAILURE</span>
        <span class="mono wrap">{{ status?.failureClass ?? status?.lastError ?? '—' }}</span>
      </div>
    </section>

    <footer class="panel-footer">
      <span>
        The application uses its own standard <code>getAgent()</code>; Lattice does not inject the
        NAI SDK, does not postMessage credentials and grants no native capability. Host frame-src
        policy and this approved record are both required.
      </span>
      <span class="mono">{{ context.interopHub.channelId }} local · {{ gateway ? 'gateway ready' : 'gateway absent' }}</span>
    </footer>
  </section>
</template>

<style scoped>
.fdc3-app-panel {
  display: flex;
  flex-direction: column;
  gap: var(--nai-space-3);
  height: 100%;
  min-height: 0;
  padding: var(--nai-space-4);
  background: var(--nai-panel);
}

.panel-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--nai-space-4);
}

.eyebrow,
.label {
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
  letter-spacing: 0.6px;
}

.panel-head h2 {
  margin: var(--nai-space-1) 0 0;
  font-size: 15px;
}

.origin {
  margin-top: 2px;
  color: var(--nai-accent);
  font-size: var(--nai-font-size-xs);
  overflow-wrap: anywhere;
}

.head-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: var(--nai-space-2);
  flex: none;
}

.chip {
  padding: 1px var(--nai-space-2);
  border: 1px solid var(--nai-line);
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
  white-space: nowrap;
}

.chip--gateway {
  border-color: var(--nai-accent);
  color: var(--nai-accent);
}

.state {
  padding: 1px var(--nai-space-2);
  border: 1px solid var(--nai-line-strong);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
}

.state--ok {
  border-color: var(--nai-ok);
  color: var(--nai-ok);
}

.state--bad {
  border-color: var(--nai-bad);
  color: var(--nai-bad);
}

.state--warn {
  border-color: var(--nai-warn);
  color: var(--nai-warn);
}

.state--pending {
  border-color: var(--nai-line-strong);
  color: var(--nai-muted);
}

.frame-wrap {
  flex: 1;
  min-height: 0;
  border: 1px solid var(--nai-line-strong);
  background: #05080a;
}

.remote-frame {
  display: block;
  width: 100%;
  height: 100%;
  border: 0;
  background: #ffffff;
}

.placeholder {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--nai-space-2);
  flex: 1;
  min-height: 160px;
  padding: var(--nai-space-6);
  border: 1px solid var(--nai-line);
  color: var(--nai-dim);
  font-size: var(--nai-font-size-sm);
  text-align: center;
}

.status-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: var(--nai-space-2);
}

.status-cell {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  padding: var(--nai-space-2) var(--nai-space-3);
  border: 1px solid var(--nai-line);
  background: var(--nai-panel-2);
}

.status-cell code,
.status-cell strong,
.status-cell span.mono {
  color: var(--nai-fg);
  font-size: var(--nai-font-size-xs);
}

.wrap {
  overflow-wrap: anywhere;
}

.alert {
  padding: var(--nai-space-2) var(--nai-space-3);
  border-left: 2px solid var(--nai-warn);
  background: var(--nai-warn-bg);
  color: var(--nai-warn);
  font-size: var(--nai-font-size-sm);
}

.alert--bad {
  border-color: var(--nai-bad);
  color: var(--nai-bad);
}

.panel-footer {
  display: flex;
  justify-content: space-between;
  gap: var(--nai-space-4);
  padding-top: var(--nai-space-2);
  border-top: 1px solid var(--nai-line);
  color: var(--nai-dim);
  font-size: var(--nai-font-size-xs);
  line-height: 1.5;
}

.mono {
  font-family: var(--nai-font-mono);
}
</style>
