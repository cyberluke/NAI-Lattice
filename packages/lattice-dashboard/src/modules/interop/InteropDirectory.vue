<script setup lang="ts">
import { computed, inject, nextTick, onMounted, ref, watch } from 'vue';
import { APP_CONTEXT_KEY } from '../../app-context';
import { LATTICE_CONTEXTS } from '../../extensions/contracts';
import {
  FinosDirectoryClient,
  remoteAppInitials,
  type FinosDirectorySnapshot,
  type FinosRemoteApp,
} from '../../interop/directory';
import { currentDashboardOrigin, validateRemoteAppUrl } from '../../interop/remote-url';
import {
  EMPTY_INTEROP_POLICY,
  hostPreviewAvailable,
  isOriginApproved,
  isOriginFrameable,
  InteropPolicyClient,
  type InteropHostPolicy,
} from '../../interop/fdc3-web/policy';
import { isApprovedFdc3App, newFdc3InstanceId } from '../../interop/fdc3-web/identity';

defineProps<{ instanceId?: string }>();

const context = inject(APP_CONTEXT_KEY);
if (context === undefined) throw new Error('interop directory context is missing');
const appContext = context;

const snapshot = ref<FinosDirectorySnapshot | null>(null);
const loading = ref(false);
const loadError = ref<string | null>(null);
const launchError = ref<string | null>(null);
const launchInfo = ref<string | null>(null);
const pending = ref<FinosRemoteApp | null>(null);
const pendingMode = ref<'preview' | 'fdc3'>('preview');
const policy = ref<InteropHostPolicy>(EMPTY_INTEROP_POLICY);
const confirmButton = ref<HTMLButtonElement | null>(null);
const channelError = ref<string | null>(null);
const channelsLoading = ref(false);
const detectingAgent = ref(false);

const directory =
  appContext.finosDirectory ??
  new FinosDirectoryClient({ dashboardOrigin: currentDashboardOrigin() });
const policyClient = appContext.interopPolicy ?? new InteropPolicyClient();

const status = appContext.interop.status;
const agentName = appContext.interop.agentName;
const channelMode = appContext.interop.channelMode;
const userChannels = appContext.interop.userChannels;
const currentUserChannel = appContext.interop.userChannel;
const channelsSupported = appContext.interop.userChannelsSupported;

const adapterReady = computed(() => status.value === 'ready');
const sourceLabel = computed(() => {
  if (snapshot.value === null) return 'NO SNAPSHOT';
  return snapshot.value.source === 'live' ? 'LIVE DIRECTORY' : 'CACHED DIRECTORY';
});
function formatStamp(value: string | null): string {
  if (value === null) return 'unknown';
  try {
    return new Date(value).toLocaleString();
  } catch {
    return value;
  }
}
const sourceTime = computed(() => formatStamp(snapshot.value?.revalidatedAt ?? null));
const contentTime = computed(() => formatStamp(snapshot.value?.contentUpdatedAt ?? null));
const channelModeLabel = computed(() => {
  if (channelMode.value === 'app') return 'app channel nai.lattice';
  if (channelMode.value === 'default') return 'default agent channel';
  return 'no channel';
});
const statusClass = computed(() => `agent-status agent-status--${status.value}`);
const policyLabel = computed(() =>
  policy.value.available ? 'HOST POLICY LIVE' : 'HOST POLICY EMPTY',
);
const policyReason = computed(() => (policy.value.available ? null : policy.value.reason));
const remoteAppsEnabled = computed(
  () => policy.value.available && policy.value.remoteApplicationsEnabled,
);
const localGatewayReady = computed(() => appContext.fdc3Gateway !== undefined);
const externalReason = computed(() => appContext.interop.reason.value);
const reasonLabel = computed(() => {
  switch (externalReason.value) {
    case 'not-found':
      return 'not installed';
    case 'discovery-timeout':
      return 'discovery timed out';
    case 'incompatible-protocol':
      return 'incompatible protocol';
    case 'permission-denied':
      return 'permission denied';
    case 'connection-failure':
      return 'connection failed';
    case 'listener-failure':
      return 'listener registration failed';
    case 'disconnected':
      return 'disconnected';
    default:
      return null;
  }
});
const externalStatusLabel = computed(() => {
  if (status.value === 'ready') return agentName.value ?? 'CONNECTED';
  if (status.value === 'initializing') return 'DETECTING';
  switch (externalReason.value) {
    case 'discovery-timeout':
      return 'TIMEOUT';
    case 'incompatible-protocol':
      return 'INCOMPATIBLE';
    case 'permission-denied':
      return 'PERMISSION DENIED';
    case 'connection-failure':
      return 'CONNECTION FAILED';
    case 'listener-failure':
      return 'BIND FAILED';
    case 'disconnected':
      return 'DISCONNECTED';
    case 'not-found':
      return 'NOT CONNECTED';
    default:
      return status.value === 'error' ? 'ERROR' : 'NOT CONNECTED';
  }
});
const externalAgentHint = computed(() => {
  const suffix = reasonLabel.value !== null ? ` (${reasonLabel.value})` : '';
  if (!adapterReady.value) {
    return `No external Desktop Agent is connected${suffix}. The built-in Lattice gateway remains the Desktop Agent for host-approved FDC3 apps.`;
  }
  return `External agent connected. ${channelModeLabel.value} · local channel nai.lattice`;
});

function isApproved(app: FinosRemoteApp): boolean {
  return isOriginApproved(policy.value, app.origin);
}

function isFrameable(app: FinosRemoteApp): boolean {
  return isOriginFrameable(policy.value, app.origin);
}

/** Any valid directory record is previewable when the host serves the shim. */
function isPreviewable(app: FinosRemoteApp): boolean {
  if (!app.available) return false;
  return isFrameable(app) || hostPreviewAvailable(policy.value);
}

function profileLabel(app: FinosRemoteApp): string {
  if (!remoteAppsEnabled.value) return 'REMOTE DISABLED';
  if (isApproved(app)) return 'FDC3 APPROVED';
  if (isPreviewable(app)) return 'DISPLAY ONLY';
  return 'HOST BLOCKED';
}

function previewTitle(app: FinosRemoteApp): string {
  if (!remoteAppsEnabled.value) {
    return 'Remote application embedding is disabled by the local capability policy; local dashboard, telemetry and historical investigations remain available';
  }
  if (!app.available) return app.unavailableReason ?? 'not launchable';
  if (isFrameable(app)) return `Display-only preview of ${app.title}`;
  if (hostPreviewAvailable(policy.value)) {
    return `Display-only preview of ${app.title} through the host sandbox`;
  }
  return 'This origin is not in the host frame-src allowlist and the host preview is unavailable';
}

async function load(force = false): Promise<void> {
  loading.value = true;
  loadError.value = null;
  try {
    const nextPolicy = await policyClient.load(force);
    policy.value = nextPolicy;
    appContext.fdc3Gateway?.setPolicy(nextPolicy);
    snapshot.value = await directory.load(force);
    appContext.fdc3Gateway?.setApprovedApps(snapshot.value.apps);
  } catch (error) {
    snapshot.value = directory.cachedSnapshot();
    if (snapshot.value !== null) {
      appContext.fdc3Gateway?.setApprovedApps(snapshot.value.apps);
    }
    loadError.value =
      error instanceof Error ? error.message : 'FINOS directory could not be reached';
  } finally {
    loading.value = false;
  }
}

async function refreshChannels(): Promise<void> {
  if (!adapterReady.value) return;
  channelsLoading.value = true;
  channelError.value = null;
  try {
    await appContext.interop.refreshUserChannels();
    if (!channelsSupported.value) {
      channelError.value = appContext.interop.lastError.value ?? 'agent does not expose user channels';
    }
  } finally {
    channelsLoading.value = false;
  }
}

async function joinChannel(channelId: string): Promise<void> {
  channelError.value = null;
  const joined = await appContext.interop.joinUserChannel(channelId);
  if (!joined) channelError.value = appContext.interop.lastError.value ?? 'channel join failed';
}

async function leaveChannel(): Promise<void> {
  channelError.value = null;
  const left = await appContext.interop.leaveCurrentChannel();
  if (!left) channelError.value = appContext.interop.lastError.value ?? 'channel leave failed';
}

function requestPreview(app: FinosRemoteApp): void {
  if (!isPreviewable(app)) return;
  pending.value = app;
  pendingMode.value = 'preview';
  launchError.value = null;
  launchInfo.value = null;
  void nextTick(() => confirmButton.value?.focus());
}

function requestFdc3(app: FinosRemoteApp): void {
  if (!remoteAppsEnabled.value) {
    launchError.value = 'remote application embedding is disabled by the local capability policy';
    return;
  }
  if (!app.available || !isApproved(app) || appContext.fdc3Gateway === undefined) return;
  pending.value = app;
  pendingMode.value = 'fdc3';
  launchError.value = null;
  launchInfo.value = null;
  void nextTick(() => confirmButton.value?.focus());
}

function cancelPreview(): void {
  pending.value = null;
}

async function confirmPreview(): Promise<void> {
  const app = pending.value;
  if (app === null) return;
  if (!remoteAppsEnabled.value) {
    launchError.value = 'remote application embedding is disabled by the local capability policy';
    pending.value = null;
    return;
  }
  const checked = validateRemoteAppUrl(app.url, {
    dashboardOrigin: currentDashboardOrigin(),
  });
  if (!checked.ok) {
    launchError.value = checked.error;
    pending.value = null;
    return;
  }
  try {
    if (pendingMode.value === 'fdc3') {
      const descriptor = {
        appId: app.appId,
        title: app.title,
        url: checked.url.toString(),
        origin: checked.origin,
        instanceId: newFdc3InstanceId(),
      };
      if (!isApprovedFdc3App(descriptor)) {
        throw new Error('approved descriptor failed the HTTPS/origin policy');
      }
      await appContext.interopHub.openApp(
        'nai.lattice.fdc3-app',
        { type: LATTICE_CONTEXTS.fdc3App, ...descriptor },
        {
          broadcast: false,
          source: { appId: 'nai.lattice.interop-directory' },
        },
      );
      launchInfo.value = `opened ${app.title} as an approved FDC3 application`;
    } else {
      const previewPath = hostPreviewAvailable(policy.value)
        ? (policy.value.previewUrl ?? undefined)
        : undefined;
      await appContext.interopHub.openApp(
        'nai.lattice.remote-app',
        {
          type: LATTICE_CONTEXTS.remoteApp,
          appId: app.appId,
          title: app.title,
          url: checked.url.toString(),
          origin: checked.origin,
          ...(previewPath !== undefined ? { previewPath } : {}),
        },
        {
          broadcast: false,
          source: { appId: 'nai.lattice.interop-directory' },
        },
      );
      launchInfo.value =
        previewPath !== undefined
          ? `opened ${app.title} in the host sandbox preview`
          : `opened ${app.title} in a display-only sandbox`;
    }
  } catch (error) {
    launchError.value = error instanceof Error ? error.message : 'remote app could not be opened';
  } finally {
    pending.value = null;
  }
}

async function launchViaAgent(app: FinosRemoteApp): Promise<void> {
  if (!remoteAppsEnabled.value) {
    launchError.value = 'remote application embedding is disabled by the local capability policy';
    return;
  }
  launchError.value = null;
  launchInfo.value = null;
  const opened = await appContext.interop.openApp(app.appId);
  if (opened === null) {
    launchError.value =
      appContext.interop.lastError.value ?? 'the external desktop agent could not open this app';
    return;
  }
  launchInfo.value = `external agent opened ${opened.appId}`;
}

function apiLabel(app: FinosRemoteApp): string {
  return app.sailInjectApi === null
    ? 'STANDARD getAgent()'
    : `SAIL INJECT ${app.sailInjectApi}`;
}

async function detectAgent(): Promise<void> {
  if (detectingAgent.value || adapterReady.value) return;
  detectingAgent.value = true;
  try {
    await appContext.interop.connect();
    if (adapterReady.value) await refreshChannels();
  } finally {
    detectingAgent.value = false;
  }
}

function intentLabel(app: FinosRemoteApp): string {
  if (app.intents.length === 0) return '—';
  const visible = app.intents.slice(0, 3).map((entry) => entry.intent);
  const suffix = app.intents.length > visible.length ? ` +${app.intents.length - visible.length}` : '';
  return `${visible.join(', ')}${suffix}`;
}

function appTitle(app: FinosRemoteApp): string {
  return app.publisher.length > 0 ? `${app.title} · ${app.publisher}` : app.title;
}

watch(status, (value) => {
  if (value === 'ready') void refreshChannels();
});

onMounted(() => {
  void load();
  if (adapterReady.value) void refreshChannels();
});
</script>

<template>
  <section class="interop-panel">
    <header class="interop-head">
      <div class="interop-title">
        <span class="eyebrow">FINOS FDC3</span>
        <h2>App Directory</h2>
        <p class="subtle">
          Remote web applications are third-party content. They are never installed as signed
          <code>nai.module.v1</code> extensions.
        </p>
      </div>
      <div class="head-actions">
        <span class="source-chip" :class="{ 'source-chip--stale': snapshot?.source === 'cached' }">
          {{ sourceLabel }}
        </span>
        <span class="policy-chip" :class="{ 'policy-chip--empty': !policy.available }">
          {{ policyLabel }}
        </span>
        <button class="btn" :disabled="loading" @click="load(true)">
          {{ loading ? 'REFRESHING…' : 'REFRESH' }}
        </button>
      </div>
    </header>

    <p v-if="snapshot" class="meta-line">
      {{ snapshot.total }} application{{ snapshot.total === 1 ? '' : 's' }} · content
      <span class="mono">{{ contentTime }}</span> · revalidated
      <span class="mono">{{ sourceTime }}</span>
    </p>
    <p v-if="loadError" class="alert" role="alert">{{ loadError }}</p>
    <p v-if="launchError" class="alert alert--bad" role="alert">{{ launchError }}</p>
    <p v-if="launchInfo" class="alert alert--ok" role="status">{{ launchInfo }}</p>

    <div v-if="!remoteAppsEnabled" class="warning-strip warning-strip--disabled" role="note">
      <strong>REMOTE EMBEDDING DISABLED</strong>
      The local capability policy disables remote FINOS application embedding at the host policy,
      CSP and preview-route boundaries. Local dashboard modules, hardware telemetry, toolbar
      communication, signed extensions, durable storage and historical investigations remain
      available. FINOS source and the directory remain intact; this restriction is explicit,
      temporary and reversible after native IPC qualification.
    </div>
    <div v-else class="warning-strip" role="note">
      <strong>HOST POLICY</strong>
      Discovery and the directory cache are same-origin. An approved FDC3 app renders directly
      under the host <code>frame-src</code> allowlist and uses its own standard
      <code>getAgent()</code> through the official WCP/DACP gateway. Every other valid directory
      record renders only through the host's sandboxed preview document, with no FDC3 messaging
      and no NAI SDK. Neither profile receives a native capability.
    </div>
    <p v-if="policyReason" class="alert" role="alert">{{ policyReason }}</p>

    <div class="table-wrap">
      <table class="directory-table" aria-label="FINOS FDC3 application directory">
        <thead>
          <tr>
            <th scope="col">Application</th>
            <th scope="col">Origin</th>
            <th scope="col">Intents</th>
            <th scope="col">Profile</th>
            <th scope="col">Declared API</th>
            <th scope="col"><span class="visually-hidden">Actions</span></th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!snapshot || snapshot.apps.length === 0">
            <td colspan="6" class="empty-row">
              {{ loading ? 'loading the FINOS directory…' : 'no directory records available' }}
            </td>
          </tr>
          <tr
            v-for="app in snapshot?.apps ?? []"
            :key="app.appId"
            :data-fdc3-app-id="app.appId"
            :data-fdc3-approved="isApproved(app) ? 'true' : 'false'"
            :class="{ 'row--unavailable': !app.available }"
          >
            <td>
              <div class="app-cell">
                <span class="app-initials" aria-hidden="true">{{ remoteAppInitials(app.title) }}</span>
                <div class="app-meta">
                  <span class="app-name">{{ appTitle(app) }}</span>
                  <span class="app-id mono">{{ app.appId }}</span>
                  <span v-if="app.note" class="app-note">{{ app.note }}</span>
                  <span v-if="!app.available" class="app-unavailable">
                    {{ app.unavailableReason ?? 'not launchable' }}
                  </span>
                </div>
              </div>
            </td>
            <td class="mono origin-cell">{{ app.origin || '—' }}</td>
            <td class="mono">{{ intentLabel(app) }}</td>
            <td>
              <span
                class="profile-chip"
                :class="{
                  'profile-chip--approved': remoteAppsEnabled && isApproved(app),
                  'profile-chip--blocked': remoteAppsEnabled && !isPreviewable(app),
                  'profile-chip--disabled': !remoteAppsEnabled,
                }"
              >
                {{ profileLabel(app) }}
              </span>
            </td>
            <td>
              <span class="api-chip" :class="{ 'api-chip--sail': app.sailInjectApi !== null }">
                {{ apiLabel(app) }}
              </span>
            </td>
            <td class="actions-cell">
              <button
                class="btn btn--small"
                data-fdc3-action="preview"
                :disabled="!isPreviewable(app)"
                :title="previewTitle(app)"
                @click="requestPreview(app)"
              >
                PREVIEW
              </button>
              <button
                class="btn btn--small"
                data-fdc3-action="open-fdc3"
                :disabled="!remoteAppsEnabled || !app.available || !isApproved(app) || appContext.fdc3Gateway === undefined"
                :title="
                  !remoteAppsEnabled
                    ? 'Remote application embedding is disabled by the local capability policy'
                    : isApproved(app)
                      ? 'Open as an approved FDC3 application using WCP/DACP'
                      : 'This origin is not in the host approved FDC3 origin list'
                "
                @click="requestFdc3(app)"
              >
                OPEN FDC3
              </button>
              <button
                class="btn btn--small btn--quiet"
                :disabled="!remoteAppsEnabled || !app.available || !adapterReady"
                :title="
                  !remoteAppsEnabled
                    ? 'Remote application embedding is disabled by the local capability policy'
                    : adapterReady
                      ? 'Open through the external Desktop Agent app directory'
                    : 'No external Desktop Agent is connected; use OPEN FDC3 for a host-approved app'
                "
                @click="launchViaAgent(app)"
              >
                VIA AGENT
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <p v-if="snapshot && snapshot.warnings.length > 0" class="warn-list">
      <span v-for="warning in snapshot.warnings" :key="warning">{{ warning }}</span>
    </p>

    <section class="agent-panel" aria-label="Desktop agents">
      <header class="agent-head">
        <div>
          <span class="eyebrow">EXTERNAL DESKTOP AGENT</span>
          <h3>{{ agentName ?? 'No external agent' }}</h3>
        </div>
        <span :class="statusClass">{{ externalStatusLabel }}</span>
      </header>
      <p class="subtle">{{ externalAgentHint }}</p>
      <div class="agent-local">
        <span class="eyebrow">BUILT-IN LATTICE GATEWAY</span>
        <span class="local-state" :class="{ 'local-state--ready': localGatewayReady }">
          {{ localGatewayReady ? 'READY · host-approved apps only' : 'ABSENT' }}
        </span>
        <button
          class="btn btn--small btn--quiet"
          :disabled="detectingAgent || adapterReady"
          @click="detectAgent"
        >
          {{ detectingAgent ? 'DETECTING…' : adapterReady ? 'CONNECTED' : 'DETECT AGAIN' }}
        </button>
      </div>
      <template v-if="adapterReady">
        <p class="meta-line">
          {{ channelModeLabel }} · local channel <code>nai.lattice</code>
        </p>
        <div class="channel-row">
          <span class="eyebrow">USER CHANNELS</span>
          <button class="btn btn--small btn--quiet" :disabled="channelsLoading" @click="refreshChannels">
            {{ channelsLoading ? 'LOADING…' : 'REFRESH' }}
          </button>
        </div>
        <p v-if="channelError" class="alert" role="alert">{{ channelError }}</p>
        <ul v-if="userChannels.length > 0" class="channel-list">
          <li v-for="channel in userChannels" :key="channel.id">
            <span class="mono">{{ channel.name ?? channel.id }}</span>
            <span v-if="currentUserChannel === channel.id" class="joined">JOINED</span>
            <button
              v-else
              class="btn btn--small"
              @click="joinChannel(channel.id)"
            >
              JOIN
            </button>
          </li>
        </ul>
        <p v-else-if="!channelsLoading" class="subtle">
          {{ channelsSupported ? 'the agent reports no user channels' : 'user channels are not exposed by this agent' }}
        </p>
        <p v-if="currentUserChannel" class="meta-line">
          Contexts broadcast on the current user channel while joined:
          <span class="mono">{{ currentUserChannel }}</span>
          <button class="link-btn" @click="leaveChannel">LEAVE</button>
        </p>
      </template>
      <p v-if="appContext.interop.lastError.value" class="alert" role="alert">
        {{ appContext.interop.lastError.value }}
      </p>
    </section>

    <Teleport to="body">
      <div v-if="pending" class="dialog-layer" @click.self="cancelPreview">
        <div
          class="dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="remote-app-title"
          tabindex="-1"
          @keydown.esc="cancelPreview"
        >
          <span class="eyebrow">
            {{ pendingMode === 'fdc3' ? 'APPROVED FDC3 APPLICATION' : 'DISPLAY-ONLY WEB APP' }}
          </span>
          <h3 id="remote-app-title">{{ pending.title }}</h3>
          <p class="dialog-origin mono">{{ pending.origin || pending.url }}</p>
          <p v-if="pendingMode === 'fdc3'">
            This opens an approved FDC3 application. It connects with its own standard
            <code>getAgent()</code> over the FINOS WCP/DACP gateway, so it can discover user
            channels and exchange standard contexts and intents with Lattice and other approved
            apps. It receives no NAI SDK, no native capability and no access to the dashboard.
          </p>
          <p v-else>
            This opens a display-only remote page in a sandboxed frame.
            <template v-if="hostPreviewAvailable(policy)">
              The host serves a script-free preview document that frames only this record's exact
              origin; the application itself is loaded directly from its own origin.
            </template>
            It receives no FDC3 messaging, no native capability and no access to the dashboard.
            Only continue if you trust this origin.
          </p>
          <p v-if="pending.sailInjectApi !== null" class="dialog-note">
            The directory declares a Sail-injected FDC3 {{ pending.sailInjectApi }} API. That
            handshake is not verified and will not be emulated.
            {{ pendingMode === 'fdc3' ? 'The app must work through standard getAgent().' : '' }}
          </p>
          <div class="dialog-actions">
            <button class="btn" @click="cancelPreview">CANCEL</button>
            <button ref="confirmButton" class="btn btn--primary" data-fdc3-action="confirm" @click="confirmPreview">
              {{ pendingMode === 'fdc3' ? 'OPEN FDC3' : 'OPEN DISPLAY-ONLY' }}
            </button>
          </div>
        </div>
      </div>
    </Teleport>
  </section>
</template>

<style scoped>
.interop-panel {
  display: flex;
  flex-direction: column;
  gap: var(--nai-space-4);
  height: 100%;
  min-height: 0;
  padding: var(--nai-space-5);
  overflow: auto;
  background: var(--nai-panel);
}

.interop-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--nai-space-4);
}

.interop-title h2 {
  margin: var(--nai-space-1) 0 0;
  font-size: 16px;
  font-weight: 600;
}

.eyebrow {
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
  letter-spacing: 0.7px;
}

.subtle {
  max-width: 760px;
  margin-top: var(--nai-space-2);
  color: var(--nai-muted);
  font-size: var(--nai-font-size-sm);
}

.head-actions {
  display: flex;
  align-items: center;
  gap: var(--nai-space-3);
  flex: none;
}

.source-chip {
  padding: 2px var(--nai-space-3);
  border: 1px solid var(--nai-ok);
  color: var(--nai-ok);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
  letter-spacing: 0.5px;
}

.source-chip--stale {
  border-color: var(--nai-warn);
  color: var(--nai-warn);
}

.policy-chip {
  padding: 1px var(--nai-space-2);
  border: 1px solid var(--nai-ok);
  color: var(--nai-ok);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
  white-space: nowrap;
}

.policy-chip--empty {
  border-color: var(--nai-warn);
  color: var(--nai-warn);
}

.profile-chip {
  display: inline-block;
  padding: 1px var(--nai-space-2);
  border: 1px solid var(--nai-line-strong);
  color: var(--nai-muted);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
  white-space: nowrap;
}

.profile-chip--approved {
  border-color: var(--nai-accent);
  color: var(--nai-accent);
}

.profile-chip--blocked {
  opacity: 0.62;
}

.profile-chip--disabled {
  border-color: var(--nai-warn);
  color: var(--nai-warn);
}

.meta-line {
  color: var(--nai-dim);
  font-size: var(--nai-font-size-sm);
}

.mono {
  font-family: var(--nai-font-mono);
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

.warning-strip {
  padding: var(--nai-space-3) var(--nai-space-4);
  border: 1px solid var(--nai-line-strong);
  border-left: 3px solid var(--nai-warn);
  background: var(--nai-panel-2);
  color: var(--nai-muted);
  font-size: var(--nai-font-size-sm);
}

.warning-strip strong {
  margin-right: var(--nai-space-3);
  color: var(--nai-warn);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
  letter-spacing: 0.6px;
}

.warning-strip--disabled {
  border-left-color: var(--nai-bad);
  color: var(--nai-text);
}

.warning-strip--disabled strong {
  color: var(--nai-bad);
}

.table-wrap {
  min-height: 120px;
  overflow: auto;
  border: 1px solid var(--nai-line);
}

.directory-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--nai-font-size-sm);
}

.directory-table th {
  position: sticky;
  top: 0;
  z-index: 1;
  padding: var(--nai-space-2) var(--nai-space-3);
  border-bottom: 1px solid var(--nai-line-strong);
  background: var(--nai-panel-3);
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
  font-weight: 500;
  letter-spacing: 0.5px;
  text-align: left;
}

.directory-table td {
  padding: var(--nai-space-3);
  border-bottom: 1px solid var(--nai-row-line);
  vertical-align: top;
}

.directory-table tr:hover td {
  background: var(--nai-hover);
}

.row--unavailable {
  opacity: 0.72;
}

.app-cell {
  display: flex;
  gap: var(--nai-space-3);
  min-width: 260px;
}

.app-initials {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  flex: none;
  border: 1px solid var(--nai-line-strong);
  color: var(--nai-accent);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
}

.app-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.app-name {
  color: var(--nai-fg);
  font-weight: 600;
}

.app-id {
  color: var(--nai-dim);
  font-size: var(--nai-font-size-xs);
}

.app-note {
  color: var(--nai-muted);
  font-size: var(--nai-font-size-xs);
}

.app-unavailable {
  color: var(--nai-bad);
  font-size: var(--nai-font-size-xs);
}

.origin-cell {
  max-width: 220px;
  overflow: hidden;
  color: var(--nai-muted);
  font-size: var(--nai-font-size-xs);
  text-overflow: ellipsis;
}

.api-chip {
  display: inline-block;
  padding: 1px var(--nai-space-2);
  border: 1px solid var(--nai-line-strong);
  color: var(--nai-muted);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
  white-space: nowrap;
}

.api-chip--sail {
  border-color: var(--nai-warn);
  color: var(--nai-warn);
}

.actions-cell {
  display: flex;
  gap: var(--nai-space-2);
  justify-content: flex-end;
}

.empty-row {
  padding: var(--nai-space-6) !important;
  color: var(--nai-dim);
  text-align: center;
}

.warn-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  color: var(--nai-warn);
  font-size: var(--nai-font-size-xs);
}

.btn {
  padding: 4px var(--nai-space-3);
  border: 1px solid var(--nai-line-strong);
  background: var(--nai-panel-2);
  color: var(--nai-fg);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
  letter-spacing: 0.4px;
  white-space: nowrap;
}

.btn:hover:not(:disabled) {
  border-color: var(--nai-accent);
  color: var(--nai-accent-strong);
  background: var(--nai-hover);
}

.btn:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}

.btn--small {
  padding: 2px var(--nai-space-2);
}

.btn--quiet {
  background: transparent;
  color: var(--nai-muted);
}

.btn--primary {
  border-color: var(--nai-accent);
  color: var(--nai-accent-strong);
  background: var(--nai-accent-bg);
}

.agent-panel {
  padding: var(--nai-space-4);
  border: 1px solid var(--nai-line);
  background: var(--nai-panel-2);
}

.agent-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--nai-space-4);
}

.agent-head h3 {
  margin-top: 2px;
  font-size: 13px;
}

.agent-status {
  padding: 1px var(--nai-space-3);
  border: 1px solid var(--nai-line-strong);
  color: var(--nai-muted);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
  text-transform: uppercase;
}

.agent-status--ready {
  border-color: var(--nai-ok);
  color: var(--nai-ok);
}

.agent-status--error {
  border-color: var(--nai-bad);
  color: var(--nai-bad);
}

.agent-status--unavailable {
  border-color: var(--nai-warn);
  color: var(--nai-warn);
}

.agent-local {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--nai-space-3);
  margin-top: var(--nai-space-3);
  padding-top: var(--nai-space-3);
  border-top: 1px solid var(--nai-line);
}

.local-state {
  padding: 1px var(--nai-space-2);
  border: 1px solid var(--nai-warn);
  color: var(--nai-warn);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
}

.local-state--ready {
  border-color: var(--nai-ok);
  color: var(--nai-ok);
}

.channel-row {
  display: flex;
  align-items: center;
  gap: var(--nai-space-3);
  margin-top: var(--nai-space-3);
}

.channel-list {
  display: flex;
  flex-wrap: wrap;
  gap: var(--nai-space-2);
  margin: var(--nai-space-2) 0 0;
  padding: 0;
  list-style: none;
}

.channel-list li {
  display: flex;
  align-items: center;
  gap: var(--nai-space-2);
  padding: 2px var(--nai-space-2);
  border: 1px solid var(--nai-line);
  font-size: var(--nai-font-size-xs);
}

.joined {
  color: var(--nai-ok);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
}

.link-btn {
  margin-left: var(--nai-space-2);
  padding: 0;
  border: 0;
  background: none;
  color: var(--nai-accent);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
  text-decoration: underline;
}

.dialog-layer {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--nai-space-6);
  background: rgba(4, 8, 10, 0.72);
}

.dialog {
  width: min(560px, 100%);
  padding: var(--nai-space-5);
  border: 1px solid var(--nai-line-strong);
  background: var(--nai-panel);
  box-shadow: var(--nai-shadow);
}

.dialog h3 {
  margin: var(--nai-space-2) 0;
  font-size: 16px;
}

.dialog-origin {
  color: var(--nai-accent);
  font-size: var(--nai-font-size-xs);
  overflow-wrap: anywhere;
}

.dialog p {
  margin-top: var(--nai-space-3);
  color: var(--nai-muted);
  font-size: var(--nai-font-size-sm);
}

.dialog-note {
  border-left: 2px solid var(--nai-warn);
  padding-left: var(--nai-space-3);
  color: var(--nai-warn) !important;
}

.dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--nai-space-3);
  margin-top: var(--nai-space-5);
}

.visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}
</style>
