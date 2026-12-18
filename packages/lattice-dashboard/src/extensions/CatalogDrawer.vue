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
import { compareSemver } from './manifest';
import ModuleConfigForm from './ModuleConfigForm.vue';
import { LATTICE_VERSION } from '../version';
import { appearanceController } from '../theme/appearance';
import {
  MODULE_FAMILY_LABELS,
  moduleFamilyForBuiltin,
  moduleFamilyForExtension,
  type ModuleFamily,
} from '../theme/saigon';

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{
  close: [];
  openModule: [module: CatalogModule];
  dragModule: [module: CatalogModule, event: PointerEvent];
}>();

function familyOf(module: CatalogModule): ModuleFamily {
  return module.kind === 'builtin'
    ? moduleFamilyForBuiltin(module.moduleType)
    : moduleFamilyForExtension(module.id, module.product);
}

function accentOf(module: CatalogModule): string {
  return appearanceController.settings.value.moduleFamilies[familyOf(module)].accent;
}

function surfaceOf(module: CatalogModule): string {
  return appearanceController.settings.value.moduleFamilies[familyOf(module)].surface;
}

function familyLabelOf(module: CatalogModule): string {
  return MODULE_FAMILY_LABELS[familyOf(module)];
}

function monogram(module: CatalogModule): string {
  const source = module.kind === 'builtin' ? module.name : module.vendor.name || module.name;
  const letters = source.replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase();
  return letters.length > 0 ? letters : 'NA';
}

function startDrag(module: CatalogModule, event: PointerEvent): void {
  if (event.button !== 0) return;
  if (module.kind === 'extension' && !module.loadable) return;
  emit('dragModule', module, event);
}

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
const installedCount = computed(
  () => new Set(catalog.extensions.value.map((module) => module.id)).size,
);
const loadableCount = computed(() => {
  const ids = new Set<string>();
  for (const module of catalog.extensions.value) {
    if (module.loadable) ids.add(module.id);
  }
  return ids.size;
});

const catalogView = ref<'latest' | 'archive'>('latest');

/**
 * The catalog is a versioned store, not a version list. Show one row per
 * module by default (newest loadable, then newest) and keep every older
 * package in the archive tab for rollback/audit.
 */
const latestExtensions = computed(() => {
  const byId = new Map<string, ExtensionModuleDescriptor>();
  for (const module of extensions.value) {
    const current = byId.get(module.id);
    if (current === undefined) {
      byId.set(module.id, module);
      continue;
    }
    const betterLoadable = module.loadable && !current.loadable;
    const newer = compareSemver(module.version, current.version) > 0;
    if (betterLoadable || (module.loadable === current.loadable && newer)) {
      byId.set(module.id, module);
    }
  }
  return [...byId.values()];
});

const latestKeys = computed(() => new Set(latestExtensions.value.map((module) => module.key)));
const archivedExtensions = computed(() =>
  extensions.value
    .filter((module) => !latestKeys.value.has(module.key))
    .slice()
    .sort((left, right) =>
      left.id === right.id
        ? compareSemver(right.version, left.version)
        : left.id.localeCompare(right.id),
    ),
);
const visibleExtensions = computed(() =>
  catalogView.value === 'latest' ? latestExtensions.value : archivedExtensions.value,
);

watch(query, () => {
  catalogView.value = 'latest';
});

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
  if (module.loadable && module.rollbackRetained) return { label: 'RETAINED', tone: 'muted' };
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
  <Transition name="nai-fade">
    <div v-if="open" class="catalog-overlay" @click.self="close">
      <Transition name="nai-surface" appear>
        <section class="catalog-drawer" role="dialog" aria-modal="true" aria-label="Module catalog">
      <header class="catalog-header">
        <div class="catalog-title">
          <span class="catalog-kicker">WORKSPACE COMPOSITION</span>
          <strong>MODULE CATALOG</strong>
          <span>{{ loadableCount }}/{{ installedCount }} installed extensions loadable · Lattice {{ LATTICE_VERSION }}</span>
        </div>
        <div class="catalog-header-actions">
          <span class="catalog-state" :class="`catalog-state--${stateLabel === 'READY' ? 'ok' : 'muted'}`">{{ stateLabel }}</span>
          <button type="button" class="catalog-ctl catalog-ctl--secondary" @click="catalog.refresh()">REFRESH</button>
          <button type="button" class="catalog-ctl catalog-ctl--ghost" aria-label="Close module catalog" @click="close">CLOSE</button>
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
          <article
            v-for="module in builtins"
            :key="module.key"
            class="catalog-row"
            :data-family="familyOf(module)"
            :style="{ '--catalog-accent': accentOf(module), '--catalog-surface': surfaceOf(module) }"
          >
            <div class="catalog-identity" aria-hidden="true">
              <span class="catalog-identity__mark">{{ monogram(module) }}</span>
              <span class="catalog-drag" title="Drag into the workspace" @pointerdown="startDrag(module, $event)">
                <svg viewBox="0 0 10 16" focusable="false">
                  <circle cx="3" cy="4" r="1" /><circle cx="7" cy="4" r="1" />
                  <circle cx="3" cy="8" r="1" /><circle cx="7" cy="8" r="1" />
                  <circle cx="3" cy="12" r="1" /><circle cx="7" cy="12" r="1" />
                </svg>
              </span>
            </div>
            <div class="catalog-row-main" @pointerdown="startDrag(module, $event)">
              <div class="catalog-row-title">
                <span class="catalog-kind">BUILT-IN</span>
                <strong>{{ module.name }}</strong>
                <span class="catalog-version">v{{ module.version }}</span>
              </div>
              <div class="catalog-row-meta">
                {{ module.vendor.name }} · {{ module.id }}
                <span class="catalog-family">{{ familyLabelOf(module) }}</span>
              </div>
              <p>{{ module.description }}</p>
              <div v-if="module.intents.length > 0" class="catalog-badges">
                <span v-for="intent in module.intents" :key="intent" class="catalog-chip">{{ intent }}</span>
              </div>
            </div>
            <div class="catalog-row-actions">
              <button type="button" class="catalog-ctl catalog-ctl--primary" @click="addModule(module)">OPEN</button>
              <span class="catalog-managed">DRAG OR OPEN</span>
            </div>
          </article>
        </section>

        <section class="catalog-section">
          <h3>INSTALLED EXTENSIONS</h3>
          <div class="catalog-view-tabs" role="tablist" aria-label="Extension version view">
            <button
              type="button"
              role="tab"
              :aria-selected="catalogView === 'latest'"
              @click="catalogView = 'latest'"
            >
              LATEST <span>{{ latestExtensions.length }}</span>
            </button>
            <button
              type="button"
              role="tab"
              :aria-selected="catalogView === 'archive'"
              :disabled="archivedExtensions.length === 0"
              @click="catalogView = 'archive'"
            >
              ARCHIVE <span>{{ archivedExtensions.length }}</span>
            </button>
          </div>
          <p v-if="visibleExtensions.length === 0" class="catalog-empty">
            {{
              catalogView === 'archive'
                ? 'No older package versions are retained for this search.'
                : catalog.rootState.value === 'missing'
                  ? 'No packages installed.'
                  : 'No installed package matches the search.'
            }}
          </p>
          <article
            v-for="module in visibleExtensions"
            :key="module.key"
            class="catalog-row"
            :class="{ 'catalog-row--blocked': !module.loadable }"
            :data-family="familyOf(module)"
            :style="{ '--catalog-accent': accentOf(module), '--catalog-surface': surfaceOf(module) }"
          >
            <div class="catalog-identity" aria-hidden="true">
              <span class="catalog-identity__mark">{{ monogram(module) }}</span>
              <span class="catalog-drag" :class="{ 'catalog-drag--disabled': !module.loadable }" title="Drag into the workspace" @pointerdown="startDrag(module, $event)">
                <svg viewBox="0 0 10 16" focusable="false">
                  <circle cx="3" cy="4" r="1" /><circle cx="7" cy="4" r="1" />
                  <circle cx="3" cy="8" r="1" /><circle cx="7" cy="8" r="1" />
                  <circle cx="3" cy="12" r="1" /><circle cx="7" cy="12" r="1" />
                </svg>
              </span>
            </div>
            <div class="catalog-row-main" @pointerdown="startDrag(module, $event)">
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
                <span class="catalog-family">{{ familyLabelOf(module) }}</span>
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
              <button type="button" class="catalog-ctl catalog-ctl--primary" :disabled="!module.loadable" @click="addModule(module)">ADD TO WORKSPACE</button>
              <button type="button" class="catalog-ctl catalog-ctl--secondary" :disabled="!module.loadable" @click="addModule(module)">DUPLICATE</button>
              <button
                v-if="module.loadable && !module.active"
                type="button"
                class="catalog-ctl catalog-ctl--secondary"
                :title="`Make ${module.id} ${module.version} the active version for new panels and FDC3 intents`"
                @click="setActive(module)"
              >
                SET ACTIVE
              </button>
              <button v-if="module.manifest?.config" type="button" class="catalog-ctl catalog-ctl--secondary" @click="toggleConfig(module)">
                {{ configuring === module.key ? 'HIDE CONFIG' : 'CONFIGURE' }}
              </button>
              <button type="button" class="catalog-ctl catalog-ctl--ghost" @click="toggleEnabled(module)">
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
        <span>Drag a module onto a tab or pane edge; OPEN stays the keyboard/click fallback.</span>
        <span>Extensions execute sandboxed (<code>connect-src 'none'</code>); installation stays installer-owned.</span>
      </footer>
        </section>
      </Transition>
    </div>
  </Transition>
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
  width: min(780px, 92vw);
  height: 100%;
  border-left: 1px solid color-mix(in srgb, var(--nai-module-hive) 46%, var(--nai-line-strong));
  border-top: 2px solid var(--nai-module-hive);
  background: var(--nai-panel);
  box-shadow: var(--nai-shadow);
}

.catalog-kicker {
  color: var(--nai-module-hive);
  font-family: var(--nai-font-mono);
  font-size: 8px;
  letter-spacing: 1.1px;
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
  color: var(--nai-module-hive);
  font-family: var(--nai-font-ui);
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

.catalog-header-actions .catalog-ctl--secondary {
  border-color: var(--nai-line-strong);
  color: var(--nai-fg);
}

.catalog-header-actions button.catalog-ctl--secondary:hover,
.catalog-row-actions .catalog-ctl--secondary:hover:not(:disabled) {
  border-color: var(--catalog-accent, var(--nai-accent));
  color: var(--catalog-accent, var(--nai-accent));
}

.catalog-header-actions .catalog-ctl--ghost {
  border-color: transparent;
  color: var(--nai-muted);
}

.catalog-header-actions button.catalog-ctl--ghost:hover,
.catalog-row-actions .catalog-ctl--ghost:hover:not(:disabled) {
  border-color: var(--nai-line-strong);
  color: var(--nai-fg);
}

/* The row action is the primary intent; a drawer close must never compete. */
.catalog-row-actions .catalog-ctl--primary {
  border-color: var(--catalog-accent, var(--nai-accent));
  background: var(--catalog-accent, var(--nai-accent));
  color: var(--nai-bg);
  font-weight: 700;
  letter-spacing: 0.6px;
  box-shadow: 0 0 0 1px
    color-mix(in srgb, var(--catalog-accent, var(--nai-accent)) 45%, transparent);
}

.catalog-row-actions .catalog-ctl--primary:hover:not(:disabled) {
  border-color: var(--catalog-accent, var(--nai-accent));
  background: var(--catalog-accent, var(--nai-accent));
  color: var(--nai-bg);
  filter: brightness(1.12);
}

.catalog-row-actions button:disabled {
  opacity: 0.35;
  filter: none;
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

.catalog-view-tabs {
  display: inline-flex;
  gap: 2px;
  margin-bottom: var(--nai-space-3);
  border: 1px solid var(--nai-line);
  border-radius: var(--nai-tab-radius, 2px);
  overflow: hidden;
}

.catalog-view-tabs button {
  height: 24px;
  padding: 0 10px;
  border: 0;
  border-right: 1px solid var(--nai-line);
  background: transparent;
  color: var(--nai-muted);
  font-family: var(--nai-font-mono);
  font-size: 9px;
  letter-spacing: 0.5px;
  cursor: pointer;
}

.catalog-view-tabs button:last-child {
  border-right: 0;
}

.catalog-view-tabs button:hover:not(:disabled) {
  color: var(--nai-fg);
  background: var(--nai-hover);
}

.catalog-view-tabs button[aria-selected='true'] {
  background: var(--catalog-accent, var(--nai-accent));
  color: var(--nai-bg);
  font-weight: 700;
}

.catalog-view-tabs button:disabled {
  opacity: 0.35;
  cursor: default;
}

.catalog-row {
  display: grid;
  grid-template-columns: 42px minmax(0, 1fr) 148px;
  align-items: start;
  gap: var(--nai-space-4);
  padding: var(--nai-space-4);
  border: var(--nai-hairline) solid var(--nai-line);
  border-left: 2px solid var(--catalog-accent, var(--nai-line-strong));
  background: var(--nai-panel-2);
  transition:
    border-color var(--nai-motion-hover) var(--nai-ease-out),
    background-color var(--nai-motion-hover) var(--nai-ease-out),
    transform var(--nai-motion-press) var(--nai-ease-out);
}

.catalog-row:hover {
  border-color: color-mix(in srgb, var(--catalog-accent, var(--nai-accent)) 42%, var(--nai-line));
  background: color-mix(in srgb, var(--catalog-surface, transparent) 28%, var(--nai-panel-2));
}

.catalog-row + .catalog-row {
  margin-top: var(--nai-space-3);
}

.catalog-row--blocked {
  border-left: 2px solid var(--nai-warn);
}

.catalog-identity {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--nai-space-3);
}

.catalog-identity__mark {
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  border: 1px solid color-mix(in srgb, var(--catalog-accent, var(--nai-accent)) 55%, var(--nai-line));
  border-radius: var(--nai-tab-radius);
  background: var(--catalog-surface, var(--nai-hover));
  color: var(--catalog-accent, var(--nai-accent));
  font-family: var(--nai-font-mono);
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.4px;
}

.catalog-drag {
  display: grid;
  place-items: center;
  width: 36px;
  height: 14px;
  color: var(--nai-dim);
  cursor: grab;
}

.catalog-drag svg {
  width: 10px;
  height: 16px;
  fill: currentColor;
}

.catalog-drag--disabled {
  opacity: 0.3;
  cursor: default;
}

.catalog-row-main {
  min-width: 0;
  cursor: grab;
}

.catalog-row-main:active {
  cursor: grabbing;
}

.catalog-family {
  display: inline-block;
  margin-left: var(--nai-space-2);
  padding: 0 4px;
  border: 1px solid color-mix(in srgb, var(--catalog-accent, var(--nai-accent)) 35%, var(--nai-line));
  color: var(--catalog-accent, var(--nai-accent));
  font-size: 8px;
  letter-spacing: 0.2px;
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

