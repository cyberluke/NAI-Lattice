<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { APP_CONTEXT_KEY } from '../../app-context';
import {
  FDC3_CONTEXTS,
  LATTICE_CONTEXTS,
  LATTICE_INTENTS,
  SIGNAL_CONTEXT_SCHEMA_VERSION,
  type Context,
} from '../../extensions/contracts';
import type { CompanyProfile, MarketDataMeta } from '../../markets/provider';
import { formatCompact } from './provenance';
import ProvenanceBadge from './ProvenanceBadge.vue';

defineProps<{ instanceId?: string }>();

const context = inject(APP_CONTEXT_KEY);
if (context === undefined) throw new Error('markets context is missing');
const appContext = context;
const markets = appContext.markets;
if (markets === undefined) throw new Error('markets store is missing');
const store = markets;

const profile = ref<CompanyProfile | null>(null);
const meta = ref<MarketDataMeta | null>(null);
const loading = ref(false);
const error = ref<string | null>(null);
let requestToken = 0;

const symbol = store.selected;
const name = store.selectedName;
const dossierNotice = ref<string | null>(null);
const fields = computed(() => {
  const current = profile.value;
  if (current === null) return [];
  return [
    { label: 'EXCHANGE', value: current.exchange },
    { label: 'SECTOR', value: current.sector },
    { label: 'INDUSTRY', value: current.industry },
    {
      label: 'MARKET CAP',
      value: current.marketCap === null ? '—' : `${formatCompact(current.marketCap)} ${current.currency ?? ''}`.trim(),
    },
    { label: 'SYMBOL', value: current.symbol },
  ];
});

async function load(): Promise<void> {
  const current = store.selected.value;
  if (current.length === 0) {
    profile.value = null;
    meta.value = null;
    error.value = 'select an instrument';
    return;
  }
  const token = ++requestToken;
  loading.value = true;
  error.value = null;
  try {
    const result = await store.provider.value.profile(current);
    if (token !== requestToken) return;
    profile.value = result.profile;
    meta.value = result.meta;
    if (result.profile !== null) {
      // The standard organization context is deliberately separate from the
      // instrument context: external FDC3 apps can react to either.
      try {
        appContext.interopHub.broadcast(
          { type: FDC3_CONTEXTS.organization, name: result.profile.name },
          { origin: 'shell', source: { appId: 'nai.lattice.markets-company' } },
        );
      } catch {
        // A malformed provider profile must not break the panel.
      }
    }
    if (result.meta.provenance === 'unavailable') {
      error.value = result.meta.detail ?? 'company profile is unavailable';
    } else if (result.profile === null) {
      error.value = 'this provider returned no company profile';
    }
  } catch (caught) {
    if (token !== requestToken) return;
    profile.value = null;
    meta.value = null;
    error.value = caught instanceof Error ? caught.message : 'company profile request failed';
  } finally {
    if (token === requestToken) loading.value = false;
  }
}

/**
 * Hands the company to the SIGNAL Dossier surface. The context is a stable
 * reference (instrument + organization + query), not copied article content.
 * The intent opens the installed dossier module on demand; a missing module is
 * reported as ordinary unavailability, never faked.
 */
function openSignalDossier(): void {
  dossierNotice.value = null;
  const instrument = store.instrumentContext();
  const organizationName = profile.value?.name ?? name.value ?? '';
  if (instrument === null || organizationName.trim().length === 0) {
    dossierNotice.value = 'select an instrument and wait for a company name first';
    return;
  }
  const dossierContext: Context = {
    type: LATTICE_CONTEXTS.signalDossier,
    schemaVersion: SIGNAL_CONTEXT_SCHEMA_VERSION,
    query: organizationName,
    instrument,
    organization: { type: FDC3_CONTEXTS.organization, name: organizationName },
    sourceApp: 'nai.lattice.markets-company',
  };
  try {
    appContext.interopHub.broadcast(dossierContext, {
      origin: 'shell',
      source: { appId: 'nai.lattice.markets-company' },
    });
  } catch {
    // The intent path below still reports a real failure.
  }
  void appContext.interopHub
    .raiseIntent(LATTICE_INTENTS.viewSignalDossier, dossierContext, undefined, {
      source: { appId: 'nai.lattice.markets-company' },
    })
    .then((resolution) => {
      dossierNotice.value = `SIGNAL Dossier resolved by ${resolution.source.appId}`;
    })
    .catch((error: unknown) => {
      dossierNotice.value =
        error instanceof Error
          ? `no installed SIGNAL Dossier handler: ${error.message}`
          : 'no installed SIGNAL Dossier handler';
    });
}

onMounted(() => {
  const current = appContext.interopHub.getCurrentContext(FDC3_CONTEXTS.instrument);
  if (current !== null) {
    const metadata = appContext.interopHub.getCurrentContextWithMetadata(FDC3_CONTEXTS.instrument);
    store.selectFromContext(current, metadata?.metadata ?? null);
  }
  void load();
});

watch(store.selected, () => {
  void load();
});

onBeforeUnmount(() => {
  requestToken += 1;
});
</script>

<template>
  <section class="company-panel">
    <header class="panel-head">
      <div>
        <span class="eyebrow">COMPANY PROFILE</span>
        <h2>{{ symbol || 'No instrument' }}</h2>
        <p v-if="name" class="company-name">{{ name }}</p>
      </div>
      <div class="head-actions">
        <ProvenanceBadge :meta="meta" show-detail />
        <button type="button" class="dossier-button" :disabled="symbol.length === 0" @click="openSignalDossier">
          SIGNAL DOSSIER
        </button>
      </div>
    </header>
    <p v-if="dossierNotice" class="dossier-notice" role="status">{{ dossierNotice }}</p>


    <div v-if="loading" class="state" role="status">
      <span class="eyebrow">LOADING</span>
      <p>requesting company profile…</p>
    </div>
    <div v-else-if="error !== null || profile === null" class="state state--error" role="status">
      <span class="eyebrow">UNAVAILABLE</span>
      <p>{{ error ?? 'no company profile returned' }}</p>
    </div>
    <template v-else>
      <dl class="profile-grid">
        <template v-for="field in fields" :key="field.label">
          <dt>{{ field.label }}</dt>
          <dd class="mono">{{ field.value }}</dd>
        </template>
      </dl>
      <section class="description">
        <span class="eyebrow">DESCRIPTION</span>
        <p>{{ profile.description || 'no description provided' }}</p>
      </section>
    </template>

    <footer class="panel-footer">
      <span>Read-only company information. No brokerage or order capability.</span>
      <span class="mono">{{ store.provider.value.id }} · {{ meta?.provenance ?? 'no data' }}</span>
    </footer>
  </section>
</template>

<style scoped>
.company-panel {
  display: flex;
  flex-direction: column;
  gap: var(--nai-space-4);
  height: 100%;
  min-height: 0;
  padding: var(--nai-space-4);
  overflow-x: hidden;
  overflow-y: auto;
  background: var(--nai-panel);
  container-type: inline-size;
}

.panel-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--nai-space-4);
  padding-bottom: var(--nai-space-3);
  border-bottom: 1px solid var(--nai-line);
}

.panel-head > div {
  min-width: 0;
}

.eyebrow {
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
  letter-spacing: 0.7px;
}

.panel-head h2 {
  margin: var(--nai-space-1) 0 0;
  font-family: var(--nai-font-mono);
  font-size: 17px;
}

.company-name {
  margin-top: 2px;
  color: var(--nai-muted);
  font-size: var(--nai-font-size-sm);
  overflow-wrap: anywhere;
}

.head-actions {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: var(--nai-space-2);
  flex: none;
}

.dossier-button {
  height: 24px;
  padding: 0 10px;
  border: 1px solid var(--nai-accent);
  background: var(--nai-accent);
  color: var(--nai-bg);
  font-family: var(--nai-font-mono);
  font-size: 9px;
  font-weight: 700;
  letter-spacing: 0.5px;
  cursor: pointer;
}

.dossier-button:hover:not(:disabled) {
  border-color: var(--nai-accent-strong);
  background: var(--nai-accent-strong);
  color: var(--nai-bg);
  filter: brightness(1.05);
}

.dossier-button:disabled {
  opacity: 0.4;
  cursor: default;
}

.dossier-notice {
  padding: var(--nai-space-2) var(--nai-space-3);
  border: 1px solid var(--nai-line);
  color: var(--nai-muted);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
}


.profile-grid {
  display: grid;
  grid-template-columns: 110px minmax(0, 1fr);
  gap: var(--nai-space-2) var(--nai-space-4);
  margin: 0;
  padding: var(--nai-space-3);
  border: 1px solid var(--nai-line);
  background: var(--nai-panel-2);
}

.profile-grid dt {
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
}

.profile-grid dd {
  margin: 0;
  color: var(--nai-fg);
  font-size: var(--nai-font-size-sm);
  overflow-wrap: anywhere;
}

.description {
  display: flex;
  flex-direction: column;
  gap: var(--nai-space-2);
  padding: var(--nai-space-3);
  border: 1px solid var(--nai-line);
  background: var(--nai-panel-2);
}

.description p {
  color: var(--nai-muted);
  font-size: var(--nai-font-size-sm);
  line-height: 1.55;
}

.state {
  display: flex;
  flex-direction: column;
  gap: var(--nai-space-2);
  padding: var(--nai-space-6);
  color: var(--nai-dim);
  font-size: var(--nai-font-size-sm);
  text-align: center;
}

.state--error {
  color: var(--nai-bad);
}

.panel-footer {
  display: flex;
  justify-content: space-between;
  gap: var(--nai-space-4);
  margin-top: auto;
  padding-top: var(--nai-space-2);
  border-top: 1px solid var(--nai-line);
  color: var(--nai-dim);
  font-size: var(--nai-font-size-xs);
  flex-wrap: wrap;
}

/* Panel content reflows on its own width, not on the window width. */
@container (max-width: 380px) {
  .panel-head {
    flex-direction: column;
  }

  .head-actions {
    flex-direction: row;
    align-items: center;
    flex-wrap: wrap;
    justify-content: flex-start;
    width: 100%;
  }

  .profile-grid {
    grid-template-columns: minmax(0, 1fr);
    gap: var(--nai-space-1);
  }

  .profile-grid dt {
    margin-top: var(--nai-space-2);
  }

  .profile-grid dd {
    margin-bottom: var(--nai-space-1);
  }

  .panel-footer {
    flex-direction: column;
    gap: var(--nai-space-1);
  }
}

.mono {
  font-family: var(--nai-font-mono);
}
</style>
