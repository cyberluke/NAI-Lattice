<script setup lang="ts">
/**
 * Module catalog: built-in analytical modules and independently installed
 * `nai.module.v1` packages in one list.
 *
 * Add/open, enable/disable and configuration operate on real catalog/profile
 * state. Remove/update are explicitly installer-managed: Lattice never mutates
 * installed package files from the dashboard.
 */
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { APP_CONTEXT_KEY } from '../app-context';
import type { CatalogModule, ExtensionModuleDescriptor } from './catalog';
import ModuleConfigForm from './ModuleConfigForm.vue';
import { LATTICE_VERSION } from '../version';

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ close: []; openModule: [module: CatalogModule] }>();

const context = inject(APP_CONTEXT_KEY);
if (context === undefined) throw new Error('catalog context is missing');
const catalog = context.extensions;

const query = ref('');
const configuring = ref<string | null>(null);
const configError = ref<string | null>(null);
const searchInput = ref<HTMLInputElement | null>(null);

const normalizedQuery = computed(() => query.value.trim().toLowerCase());

function matches(module: CatalogModule): boolean {
  const needle = normalizedQuery.value;
  if (needle.length === 0) return true;
  const haystack = [
    module.name,
    module.id,
    module.vendor.name,
    module.vendor.id,
    module.kind === 'extension' ? module.product : '',
    module.description,
  ]
    .join(' ')
    .toLowerCase();
  return haystack.includes(needle);
}

const builtins = computed(() => catalog.builtins.value.filter(matches));
const extensions = computed(() => catalog.extensions.value.filter(matches));
const installedCount = computed(() => catalog.extensions.value.length);
const loadableCount = computed(
  () => catalog.extensions.value.filter((module) => module.loadable).length,
);

const stateLabel = computed(() => {
  switch (catalog.catalogState.value) {
    case 'loading':
      return 'SCANNING';
    case 'error':
      return 'CATALOG ERROR';
    case 'ready':
      return catalog.rootState.value === 'missing' ? 'NO EXTENSIONS' : 'READY';
    default:
      return 'IDLE';
  }
});

function shortHash(value: string | null): string {
  return value === null ? '—' : `${value.slice(0, 10)}…`;
}

function statusOf(module: ExtensionModuleDescriptor): {
  label: string;
  tone: 'ok' | 'warn' | 'bad' | 'muted';
} {
  if (module.loadable && module.active) return { label: 'ACTIVE', tone: 'ok' };
  if (module.loadable && module.recommended) return { label: 'RECOMMENDED', tone: 'ok' };
  if (module.loadable && module.rollbackRetained) return { label: 'ROLLBACK RETAINED', tone: 'muted' };
  if (module.loadable) return { label: 'LOADABLE', tone: 'ok' };
  if (!module.publisher.verified) return { label: 'UNSIGNED', tone: 'bad' };
  if (!module.hostLoadable) return { label: 'INTEGRITY FAILED', tone: 'bad' };
  if (!module.validation.ok) return { label: 'INVALID MANIFEST', tone: 'bad' };
  if (!module.compatible) return { label: 'INCOMPATIBLE', tone: 'warn' };
  if (!module.enabled) return { label: 'DISABLED', tone: 'muted' };
  return { label: 'UNAVAILABLE', tone: 'warn' };
}

function setActive(module: ExtensionModuleDescriptor): void {
  catalog.setActiveVersion(module.id, module.version);
}

// Do not name this `open`: it would shadow the `open` prop in the template
// and make the drawer render unconditionally (found in real WebView2/Chromium).
function addModule(module: CatalogModule): void {
  if (module.kind === 'extension' && !module.loadable) return;
  emit('openModule', module);
}

function toggleEnabled(module: ExtensionModuleDescriptor): void {
  catalog.setEnabled(module, !module.enabled);
}

function toggleConfig(module: ExtensionModuleDescriptor): void {
  configuring.value = configuring.value === module.key ? null : module.key;
  configError.value = null;
}

function applyConfig(module: ExtensionModuleDescriptor, config: Record<string, unknown>): void {
  const error = catalog.setConfig(module, config);
  configError.value = error;
  if (error === null) configuring.value = null;
}

function close(): void {
  emit('close');
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && props.open) close();
}

watch(
  () => props.open,
  (open) => {
    if (!open) {
      configuring.value = null;
      return;
    }
    void catalog.refresh();
    void nextTick(() => searchInput.value?.focus());
  },
);

onMounted(() => window.addEventListener('keydown', onKeydown));
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown));
</script>

<template>
  <div v-if="open" class="catalog-overlay" @click.self="close">
    <section class="catalog-drawer" role="dialog" aria-modal="true" aria-label="Module catalog">
      <header class="catalog-header">
        <div class="catalog-title">
          <strong>MODULE CATALOG</strong>
          <span>{{ loadableCount }}/{{ installedCount }} installed extensions loadable · Lattice {{ LATTICE_VERSION }}</span>
        </div>
        <div class="catalog-header-actions">
          <span class="catalog-state" :class="`catalog-state--${stateLabel === 'READY' ? 'ok' : 'muted'}`">{{ stateLabel }}</span>
          <button type="button" @click="catalog.refresh()">REFRESH</button>
          <button type="button" aria-label="Close module catalog" @click="close">CLOSE</button>
        </div>
      </header>

      <div class="catalog-toolbar">
        <input
          ref="searchInput"
          v-model="query"
          type="search"
          placeholder="Search modules, vendors, products…"
          aria-label="Search module catalog"
        />
        <span class="catalog-count">{{ builtins.length }} built-in · {{ extensions.length }} extension</span>
      </div>

      <div v-if="catalog.error.value !== null" class="catalog-notice catalog-notice--bad" role="alert">
        {{ catalog.error.value }} — built-in modules remain available; installed extensions cannot be listed.
      </div>
      <div v-else-if="catalog.rootState.value === 'missing'" class="catalog-notice">
        No extension packages are installed. The installer/NAI OS provisions
        <code>%LOCALAPPDATA%\NAI\Lattice\extensions\&lt;id&gt;\&lt;version&gt;\module.json</code>.
      </div>

      <div class="catalog-scroll">
        <section class="catalog-section">
          <h3>FIRST-PARTY ANALYTICAL MODULES</h3>
          <article v-for="module in builtins" :key="module.key" class="catalog-row">
            <div class="catalog-row-main">
              <div class="catalog-row-title">
                <span class="catalog-kind">BUILT-IN</span>
                <strong>{{ module.name }}</strong>
                <span class="catalog-version">v{{ module.version }}</span>
              </div>
              <div class="catalog-row-meta">{{ module.vendor.name }} · {{ module.id }}</div>
              <p>{{ module.description }}</p>
              <div v-if="module.intents.length > 0" class="catalog-badges">
                <span v-for="intent in module.intents" :key="intent" class="catalog-chip">{{ intent }}</span>
              </div>
            </div>
            <div class="catalog-row-actions">
              <button type="button" @click="addModule(module)">OPEN</button>
            </div>
          </article>
        </section>

        <section class="catalog-section">
          <h3>INSTALLED EXTENSIONS</h3>
          <p v-if="extensions.length === 0" class="catalog-empty">
            {{ catalog.rootState.value === 'missing' ? 'No packages installed.' : 'No installed package matches the search.' }}
          </p>
          <article
            v-for="module in extensions"
            :key="module.key"
            class="catalog-row"
            :class="{ 'catalog-row--blocked': !module.loadable }"
          >
            <div class="catalog-row-main">
              <div class="catalog-row-title">
                <span class="catalog-kind catalog-kind--extension">EXTENSION</span>
                <strong>{{ module.name }}</strong>
                <span class="catalog-version">v{{ module.version }}</span>
                <span class="catalog-status" :class="`catalog-status--${statusOf(module).tone}`">
                  {{ statusOf(module).label }}
                </span>
              </div>
              <div class="catalog-row-meta">
                {{ module.vendor.name || 'unknown vendor' }} · {{ module.id }}
                <span v-if="module.product.length > 0"> · {{ module.product }}</span>
              </div>
              <p v-if="module.description.length > 0">{{ module.description }}</p>
              <div class="catalog-badges">
                <span
                  class="catalog-chip"
                  :class="module.publisher.verified ? 'catalog-chip--ok' : 'catalog-chip--bad'"
                  :title="module.publisher.error ?? module.publisher.keyId"
                >
                  {{ module.publisher.verified ? 'PUBLISHER' : 'UNSIGNED' }}
                  {{ module.publisher.verified ? module.publisher.vendorId + ' / ' + module.publisher.keyId : '' }}
                </span>
                <span class="catalog-chip" :class="module.integrity.verified ? 'catalog-chip--ok' : 'catalog-chip--bad'">
                  SHA-256 {{ module.integrity.filesChecked }}/{{ module.integrity.filesDeclared }}
                </span>
                <span class="catalog-chip" :title="module.manifestSha256 ?? ''">
                  manifest {{ shortHash(module.manifestSha256) }}
                </span>
                <span v-if="module.manifest !== null && module.manifest.minLatticeVersion" class="catalog-chip">
                  min Lattice {{ module.manifest.minLatticeVersion }}
                </span>
                <span v-for="capability in module.manifest?.capabilities ?? []" :key="capability" class="catalog-chip catalog-chip--cap">
                  {{ capability }}
                </span>
              </div>
              <div
                v-if="module.manifest !== null && (module.manifest.fdc3.contexts.publishes.length > 0 || module.manifest.fdc3.intents.handles.length > 0)"
                class="catalog-interop"
              >
                <span v-if="module.manifest.fdc3.contexts.publishes.length > 0">
                  ctx→ {{ module.manifest.fdc3.contexts.publishes.join(', ') }}
                </span>
                <span v-if="module.manifest.fdc3.intents.handles.length > 0">
                  intent← {{ module.manifest.fdc3.intents.handles.join(', ') }}
                </span>
              </div>
              <p v-if="module.unavailableReason !== null" class="catalog-reason">{{ module.unavailableReason }}</p>

              <ModuleConfigForm
                v-if="configuring === module.key && module.manifest?.config"
                class="catalog-config"
                :schema="module.manifest.config.schema"
                :model-value="catalog.configFor(module)"
                apply-label="SAVE DEFAULT"
                @apply="applyConfig(module, $event)"
              />
              <p v-if="configuring === module.key && configError !== null" class="catalog-reason" role="alert">
                {{ configError }}
              </p>
            </div>
            <div class="catalog-row-actions">
              <button type="button" :disabled="!module.loadable" @click="addModule(module)">ADD TO WORKSPACE</button>
              <button type="button" :disabled="!module.loadable" @click="addModule(module)">DUPLICATE</button>
              <button
                v-if="module.loadable && !module.active"
                type="button"
                :title="`Make ${module.id} ${module.version} the active version for new panels and FDC3 intents`"
                @click="setActive(module)"
              >
                SET ACTIVE
              </button>
              <button v-if="module.manifest?.config" type="button" @click="toggleConfig(module)">
                {{ configuring === module.key ? 'HIDE CONFIG' : 'CONFIGURE' }}
              </button>
              <button type="button" @click="toggleEnabled(module)">
                {{ module.enabled ? 'DISABLE' : 'ENABLE' }}
              </button>
              <span class="catalog-managed" title="Package files are owned by the installer">
                REMOVE / UPDATE: INSTALLER
              </span>
            </div>
          </article>
        </section>
      </div>

      <footer class="catalog-footer">
        <span>Extensions execute in a sandboxed iframe with <code>connect-src 'none'</code>; telemetry is brokered.</span>
        <span>Installation is owned by NAI OS / the product installer.</span>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.catalog-overlay {
  position: fixed;
  inset: 0;
  z-index: 90;
  display: flex;
  align-items: stretch;
  justify-content: flex-end;
  background: rgba(3, 6, 9, 0.62);
}

.catalog-drawer {
  display: flex;
  flex-direction: column;
  width: min(760px, 92vw);
  height: 100%;
  border-left: var(--nai-hairline) solid var(--nai-line-strong);
  background: var(--nai-panel);
  box-shadow: var(--nai-shadow);
}

.catalog-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--nai-space-5);
  padding: var(--nai-space-4) var(--nai-space-5);
  border-bottom: var(--nai-hairline) solid var(--nai-line);
  background: var(--nai-header-bg);
}

.catalog-title {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.catalog-title strong {
  color: var(--nai-fg);
  font-size: var(--nai-font-size-sm);
  letter-spacing: 0.8px;
}

.catalog-title span {
  color: var(--nai-dim);
  font-size: var(--nai-font-size-xs);
}

.catalog-header-actions {
  display: flex;
  align-items: center;
  gap: var(--nai-space-3);
}

.catalog-state {
  color: var(--nai-muted);
  font-size: 9px;
  letter-spacing: 0.6px;
}

.catalog-state--ok {
  color: var(--nai-ok);
}

.catalog-header-actions button,
.catalog-row-actions button {
  height: 22px;
  padding: 0 var(--nai-space-4);
  border: var(--nai-hairline) solid var(--nai-line-strong);
  border-radius: 0;
  background: transparent;
  color: var(--nai-muted);
  font-family: var(--nai-font-ui);
  font-size: 9px;
  letter-spacing: 0.5px;
  white-space: nowrap;
}

.catalog-header-actions button:hover,
.catalog-row-actions button:hover:not(:disabled) {
  border-color: var(--nai-accent);
  color: var(--nai-accent);
}

.catalog-row-actions button:disabled {
  opacity: 0.35;
}

.catalog-toolbar {
  display: flex;
  align-items: center;
  gap: var(--nai-space-4);
  padding: var(--nai-space-3) var(--nai-space-5);
  border-bottom: var(--nai-hairline) solid var(--nai-line);
}

.catalog-toolbar input {
  flex: 1 1 auto;
  height: 24px;
  padding: 0 var(--nai-space-4);
  border: var(--nai-hairline) solid var(--nai-line);
  border-radius: 0;
  background: var(--nai-panel-2);
  color: var(--nai-fg);
  font-family: var(--nai-font-ui);
  font-size: var(--nai-font-size-xs);
}

.catalog-toolbar input:focus-visible {
  border-color: var(--nai-focus);
  outline: none;
}

.catalog-count {
  color: var(--nai-dim);
  font-size: var(--nai-font-size-xs);
  white-space: nowrap;
}

.catalog-notice {
  margin: var(--nai-space-4) var(--nai-space-5) 0;
  padding: var(--nai-space-3) var(--nai-space-4);
  border-left: 2px solid var(--nai-accent);
  background: var(--nai-accent-bg);
  color: var(--nai-muted);
  font-size: var(--nai-font-size-xs);
}

.catalog-notice--bad {
  border-left-color: var(--nai-bad);
  color: var(--nai-bad);
}

.catalog-notice code,
.catalog-footer code {
  color: var(--nai-fg);
  font-family: var(--nai-font-ui);
}

.catalog-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: var(--nai-space-4) var(--nai-space-5) 24px;
  scrollbar-width: thin;
  scrollbar-color: var(--nai-scrollbar-thumb) transparent;
}

.catalog-scroll::-webkit-scrollbar {
  width: 8px;
}

.catalog-scroll::-webkit-scrollbar-thumb {
  background: var(--nai-scrollbar-thumb);
}

.catalog-section {
  margin-bottom: var(--nai-space-6);
}

.catalog-section h3 {
  margin: 0 0 var(--nai-space-3);
  color: var(--nai-dim);
  font-size: 9px;
  font-weight: 500;
  letter-spacing: 0.8px;
}

.catalog-empty {
  margin: 0;
  color: var(--nai-muted);
  font-size: var(--nai-font-size-xs);
}

.catalog-row {
  display: flex;
  gap: var(--nai-space-5);
  padding: var(--nai-space-4);
  border: var(--nai-hairline) solid var(--nai-line);
  background: var(--nai-panel-2);
}

.catalog-row + .catalog-row {
  margin-top: var(--nai-space-3);
}

.catalog-row--blocked {
  border-left: 2px solid var(--nai-warn);
}

.catalog-row-main {
  flex: 1 1 auto;
  min-width: 0;
}

.catalog-row-title {
  display: flex;
  align-items: baseline;
  gap: var(--nai-space-3);
  flex-wrap: wrap;
}

.catalog-row-title strong {
  color: var(--nai-fg);
  font-size: var(--nai-font-size-sm);
}

.catalog-kind {
  padding: 1px 4px;
  border: var(--nai-hairline) solid var(--nai-line-strong);
  color: var(--nai-dim);
  font-size: 8px;
  letter-spacing: 0.5px;
}

.catalog-kind--extension {
  border-color: var(--nai-accent);
  color: var(--nai-accent);
}

.catalog-version {
  color: var(--nai-muted);
  font-size: var(--nai-font-size-xs);
}

.catalog-status {
  font-size: 8px;
  letter-spacing: 0.5px;
}

.catalog-status--ok {
  color: var(--nai-ok);
}

.catalog-status--warn {
  color: var(--nai-warn);
}

.catalog-status--bad {
  color: var(--nai-bad);
}

.catalog-status--muted {
  color: var(--nai-dim);
}

.catalog-row-meta {
  margin-top: 2px;
  color: var(--nai-dim);
  font-size: var(--nai-font-size-xs);
}

.catalog-row p {
  margin: var(--nai-space-3) 0 0;
  color: var(--nai-muted);
  font-size: var(--nai-font-size-xs);
  line-height: 1.45;
}

.catalog-badges {
  display: flex;
  flex-wrap: wrap;
  gap: var(--nai-space-2);
  margin-top: var(--nai-space-3);
}

.catalog-chip {
  padding: 1px 4px;
  border: var(--nai-hairline) solid var(--nai-line);
  color: var(--nai-muted);
  font-size: 8px;
  letter-spacing: 0.2px;
}

.catalog-chip--ok {
  border-color: var(--nai-ok);
  color: var(--nai-ok);
}

.catalog-chip--bad {
  border-color: var(--nai-bad);
  color: var(--nai-bad);
}

.catalog-chip--cap {
  border-color: var(--nai-kpi-border);
  color: var(--nai-fg-soft);
}

.catalog-interop {
  display: flex;
  flex-wrap: wrap;
  gap: var(--nai-space-4);
  margin-top: var(--nai-space-3);
  color: var(--nai-accent);
  font-size: 8px;
  letter-spacing: 0.2px;
}

.catalog-reason {
  color: var(--nai-warn) !important;
}

.catalog-row-actions {
  display: flex;
  flex: 0 0 148px;
  flex-direction: column;
  align-items: stretch;
  gap: var(--nai-space-2);
}

.catalog-managed {
  color: var(--nai-dim);
  font-size: 8px;
  letter-spacing: 0.3px;
  text-align: right;
}

.catalog-config {
  margin-top: var(--nai-space-4);
  padding: var(--nai-space-4);
  border: var(--nai-hairline) solid var(--nai-line);
  background: var(--nai-panel);
}

.catalog-footer {
  display: flex;
  justify-content: space-between;
  gap: var(--nai-space-5);
  padding: var(--nai-space-3) var(--nai-space-5);
  border-top: var(--nai-hairline) solid var(--nai-line);
  color: var(--nai-dim);
  font-size: 8px;
  letter-spacing: 0.2px;
}
</style>
