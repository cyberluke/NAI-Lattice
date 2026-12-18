<script setup lang="ts">
import { computed, inject, ref } from 'vue';
import { APP_CONTEXT_KEY } from '../../app-context';
import { currentDashboardOrigin } from '../../interop/remote-url';
import { isRemoteAppDescriptor, type RemoteAppDescriptor } from '../../workspace/schema';

const props = defineProps<{
  instanceId?: string;
  remote?: RemoteAppDescriptor;
}>();

const context = inject(APP_CONTEXT_KEY);
const reloadKey = ref(0);
const agentError = ref<string | null>(null);
const agentInfo = ref<string | null>(null);

const descriptor = computed<RemoteAppDescriptor | null>(() => {
  if (!isRemoteAppDescriptor(props.remote)) return null;
  // A remote frame must never be same-origin with the dashboard: that would
  // turn a directory record into privileged same-origin content.
  if (props.remote.origin === currentDashboardOrigin()) return null;
  return props.remote;
});

const invalidReason = computed(() => {
  if (props.remote === undefined) return 'no remote app descriptor was persisted with this panel';
  if (!isRemoteAppDescriptor(props.remote)) {
    return 'the persisted remote app descriptor failed the HTTPS/origin security policy';
  }
  return 'a remote app must not share the dashboard origin';
});

const previewMode = computed(() => descriptor.value?.previewPath !== undefined);

/**
 * A host preview document is same-origin, script-free and frames exactly this
 * record's origin. Without it, only a direct frame is possible; that is the
 * plain-browser/dev fallback, and the host CSP still applies.
 */
const frameSrc = computed<string | null>(() => {
  const app = descriptor.value;
  if (app === null) return null;
  if (app.previewPath === undefined) return app.url;
  const origin = currentDashboardOrigin();
  if (origin.length === 0) return null;
  try {
    const preview = new URL(app.previewPath, origin);
    preview.searchParams.set('appId', app.appId);
    return preview.toString();
  } catch {
    return null;
  }
});

const adapterReady = computed(() => context?.interop.status.value === 'ready');

function reload(): void {
  reloadKey.value += 1;
}

async function openViaAgent(): Promise<void> {
  agentError.value = null;
  agentInfo.value = null;
  const app = descriptor.value;
  if (app === null || context === undefined) return;
  const opened = await context.interop.openApp(app.appId);
  if (opened === null) {
    agentError.value =
      context.interop.lastError.value ?? 'the external desktop agent could not open this app';
    return;
  }
  agentInfo.value = `external agent opened ${opened.appId}`;
}

function openDirectory(): void {
  void context?.interopHub.openApp('nai.lattice.interop-directory').catch(() => {
    // The directory module may be unavailable in a reduced host.
  });
}
</script>

<template>
  <section class="remote-panel">
    <header class="remote-head">
      <div class="remote-title">
        <span class="eyebrow">REMOTE WEB APP · SANDBOX</span>
        <h2>{{ descriptor?.title ?? 'Remote FDC3 App' }}</h2>
        <p v-if="descriptor" class="remote-origin mono">{{ descriptor.origin }}</p>
        <p v-else class="remote-origin">{{ invalidReason }}</p>
      </div>
      <div class="remote-actions">
        <span class="chip" :class="previewMode ? 'chip--preview' : 'chip--sandbox'">
          {{ previewMode ? 'HOST SANDBOX PREVIEW' : 'DIRECT SANDBOX' }}
        </span>
        <span class="chip">NO FDC3 INJECTION</span>
        <span class="chip">NO NATIVE ACCESS</span>
        <button class="btn" :disabled="descriptor === null" @click="reload">RELOAD</button>
        <button
          class="btn btn--quiet"
          :disabled="descriptor === null || !adapterReady"
          :title="adapterReady ? 'Open through the external Desktop Agent directory' : 'No external Desktop Agent connected'"
          @click="openViaAgent"
        >
          VIA AGENT
        </button>
      </div>
    </header>

    <p v-if="agentError" class="alert alert--bad" role="alert">{{ agentError }}</p>
    <p v-if="agentInfo" class="alert alert--ok" role="status">{{ agentInfo }}</p>

    <div v-if="descriptor" class="frame-wrap">
      <iframe
        :key="reloadKey"
        :src="frameSrc ?? undefined"
        :title="descriptor.title"
        class="remote-frame"
        :data-remote-preview="previewMode ? 'host' : 'direct'"
        sandbox="allow-scripts allow-same-origin allow-forms"
        referrerpolicy="no-referrer"
        allow="fullscreen"
      />
    </div>

    <div v-else class="invalid-state" role="alert">
      <span class="eyebrow">REMOTE APP REFUSED</span>
      <p>{{ invalidReason }}</p>
      <button class="btn" @click="openDirectory">OPEN INTEROP DIRECTORY</button>
    </div>

    <footer class="remote-footer">
      <span class="mono">{{ descriptor?.appId ?? '—' }}</span>
      <span v-if="previewMode">
        This is third-party web content inside the host's script-free preview document. The
        application is loaded directly from its own origin. Lattice does not inject
        <code>window.fdc3</code>, does not post messages into it and grants it no native
        capability. Use <strong>OPEN FDC3</strong> for a host-approved app that needs FDC3
        messaging.
      </span>
      <span v-else>
        This frame is third-party web content. Lattice does not inject <code>window.fdc3</code>,
        does not post messages into it and grants it no native capability. Use an external
        Desktop Agent for real FDC3 interop.
      </span>
    </footer>
  </section>
</template>

<style scoped>
.remote-panel {
  display: flex;
  flex-direction: column;
  gap: var(--nai-space-3);
  height: 100%;
  min-height: 0;
  padding: var(--nai-space-4);
  background: var(--nai-panel);
}

.remote-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--nai-space-4);
}

.remote-title h2 {
  margin: var(--nai-space-1) 0 0;
  font-size: 15px;
}

.remote-origin {
  margin-top: 2px;
  color: var(--nai-muted);
  font-size: var(--nai-font-size-xs);
  overflow-wrap: anywhere;
}

.eyebrow {
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
  letter-spacing: 0.7px;
}

.mono {
  font-family: var(--nai-font-mono);
}

.remote-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: var(--nai-space-2);
}

.chip {
  padding: 1px var(--nai-space-2);
  border: 1px solid var(--nai-line);
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
  white-space: nowrap;
}

.chip--sandbox {
  border-color: var(--nai-warn);
  color: var(--nai-warn);
}

.chip--preview {
  border-color: var(--nai-accent);
  color: var(--nai-accent);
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

.invalid-state {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--nai-space-3);
  padding: var(--nai-space-6);
  border: 1px solid var(--nai-bad);
  background: var(--nai-warn-bg);
  color: var(--nai-muted);
}

.invalid-state .eyebrow {
  color: var(--nai-bad);
}

.remote-footer {
  display: flex;
  gap: var(--nai-space-4);
  padding-top: var(--nai-space-2);
  border-top: 1px solid var(--nai-line);
  color: var(--nai-dim);
  font-size: var(--nai-font-size-xs);
}

.remote-footer .mono {
  flex: none;
  color: var(--nai-muted);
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

.alert--ok {
  border-color: var(--nai-ok);
  background: var(--nai-accent-bg);
  color: var(--nai-ok);
}

.btn {
  padding: 3px var(--nai-space-3);
  border: 1px solid var(--nai-line-strong);
  background: var(--nai-panel-2);
  color: var(--nai-fg);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
  letter-spacing: 0.4px;
}

.btn:hover:not(:disabled) {
  border-color: var(--nai-accent);
  color: var(--nai-accent-strong);
}

.btn:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}

.btn--quiet {
  background: transparent;
  color: var(--nai-muted);
}
</style>
