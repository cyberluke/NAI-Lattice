<script setup lang="ts">
/**
 * Module tab. It owns module identity (family colour + vendor mark) while all
 * drag handling stays on Dockview's `.dv-tab` host, so pointer-driven reorder,
 * cross-group docking and group drag are unaffected.
 *
 * dockview-vue mounts a tab renderer with one prop, `params`, containing the
 * panel context `{ params, api, containerApi, tabLocation }`; the title is read
 * from the panel API because the Vue adapter does not forward it separately.
 */
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { DockviewPanelApi } from 'dockview-vue';
import { APP_CONTEXT_KEY, type LatticeAppContext } from '../app-context';
import type { ExtensionModuleDescriptor } from '../extensions/catalog';
import { appearanceController } from '../theme/appearance';
import {
  compactTabLabel,
  isDarkBackground,
  tabArtworkGroupKey,
  tabArtworkLayout,
  verifiedTabArtwork,
} from '../extensions/branding';
import {
  MODULE_TITLES,
  isBuiltinModuleParams,
  isExtensionModuleParams,
  isModuleParams,
} from '../workspace/schema';
import {
  moduleFamilyForBuiltin,
  moduleFamilyForExtension,
  type ModuleFamily,
} from '../theme/saigon';

interface TabContext {
  api: DockviewPanelApi;
  params: unknown;
  containerApi?: unknown;
  tabLocation?: unknown;
}

const props = defineProps<{ params?: TabContext }>();

const tab = computed(() => props.params ?? null);
const api = computed(() => tab.value?.api ?? null);
const moduleParams = computed(() => tab.value?.params ?? null);
const active = ref(false);
const title = ref('Module');
let activeDisposable: { dispose(): void } | null = null;
let titleDisposable: { dispose(): void } | null = null;

function fallbackTitle(params: unknown): string {
  if (isModuleParams(params)) {
    if (isBuiltinModuleParams(params)) return MODULE_TITLES[params.moduleType];
    if (isExtensionModuleParams(params)) return params.extensionName;
  }
  return 'Module';
}

function syncTitle(): void {
  const instance = api.value;
  title.value = instance?.title?.trim() || fallbackTitle(moduleParams.value);
}

watch(
  api,
  (instance) => {
    activeDisposable?.dispose();
    titleDisposable?.dispose();
    activeDisposable = null;
    titleDisposable = null;
    if (instance === null) return;
    active.value = instance.isActive;
    activeDisposable = instance.onDidActiveChange((event) => {
      active.value = event.isActive;
    });
    titleDisposable = instance.onDidTitleChange(() => syncTitle());
    syncTitle();
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  activeDisposable?.dispose();
  titleDisposable?.dispose();
});

const family = computed<ModuleFamily>(() => {
  const params = moduleParams.value;
  if (!isModuleParams(params)) return 'observability';
  if (isBuiltinModuleParams(params)) return moduleFamilyForBuiltin(params.moduleType);
  if (isExtensionModuleParams(params)) {
    return moduleFamilyForExtension(params.extensionId, params.extensionName);
  }
  return 'observability';
});

const accent = computed(() => appearanceController.settings.value.moduleFamilies[family.value].accent);
const closeVisible = computed(() => appearanceController.settings.value.tabs.closeButtons);
const panelId = computed(() => (isModuleParams(moduleParams.value) ? moduleParams.value.instanceId : undefined));

/* --------------------------------------------------------------- branding */

const appContext = inject<LatticeAppContext | undefined>(APP_CONTEXT_KEY, undefined);
const catalog = appContext?.extensions;

/** A tab badge for the panel that owns an active attention finding. */
const panelFinding = computed(() => {
  const params = moduleParams.value;
  if (!isBuiltinModuleParams(params)) return null;
  const attention = appContext?.summary?.summary.value?.attention;
  if (attention === null || attention === undefined) return null;
  return attention.findings.find((finding) => finding.panel === params.moduleType) ?? null;
});

const extensionModule = computed(() => {
  const params = moduleParams.value;
  if (catalog === undefined || !isExtensionModuleParams(params)) return undefined;
  return catalog.findExtension(params.extensionId, params.extensionVersion);
});

const darkTabBackground = computed(() =>
  isDarkBackground(appearanceController.settings.value.semantic.panelAlt),
);
const resolvedArtwork = computed(() =>
  verifiedTabArtwork(extensionModule.value, darkTabBackground.value),
);
const artworkUrl = computed(
  () => extensionModule.value?.artworkOverrideUrl ?? resolvedArtwork.value?.url ?? null,
);
const displayTitle = computed(() => extensionModule.value?.name ?? title.value);
const artworkFailed = ref(false);

watch(artworkUrl, () => {
  artworkFailed.value = false;
});

const showArtwork = computed(
  () =>
    appearanceController.settings.value.tabs.graphicalTitles &&
    artworkUrl.value !== null &&
    !artworkFailed.value,
);

/*
 * The signed LUSI 1.1.3 artwork is 479×192 (a full lockup), not a 5:1
 * wordmark. Rendering it contained in the nominal 100×20 box leaves it half
 * empty and unreadably small. Measure the verified image once and switch tall
 * sources to a full-width band; the package bytes stay untouched.
 */
const artImg = ref<HTMLImageElement | null>(null);
const artworkSize = ref<{ width: number; height: number } | null>(null);

function readArtworkAspect(): void {
  const image = artImg.value;
  if (image === null || image.naturalWidth <= 0 || image.naturalHeight <= 0) {
    artworkSize.value = null;
    return;
  }
  artworkSize.value = { width: image.naturalWidth, height: image.naturalHeight };
}

const artworkLayout = computed<'mark' | 'band' | 'full'>(() => {
  if (!showArtwork.value) return 'mark';
  const forced = extensionModule.value?.artworkLayoutOverride;
  if (forced !== null && forced !== undefined) return forced;
  return artworkSize.value !== null &&
    tabArtworkLayout(artworkSize.value.width, artworkSize.value.height) === 'band'
    ? 'band'
    : 'mark';
});
const artworkBand = computed(() => artworkLayout.value === 'band');
const artworkFull = computed(() => artworkLayout.value === 'full');

watch(showArtwork, (visible) => {
  if (!visible) artworkSize.value = null;
});

onMounted(readArtworkAspect);

const brandSiblings = computed(() => {
  const current = extensionModule.value;
  if (current === undefined || catalog === undefined) return [];
  // First-party canonical branding is a single wordmark; there is no compact
  // sibling label to compute and the override art already carries the name.
  if (current?.artworkOverrideUrl) return [];
  const artwork = resolvedArtwork.value;
  if (artwork === null) return [];
  // A product family is a set of module ids sharing one wordmark. Multiple
  // installed versions of the same module are still one tab identity.
  const seen = new Set<string>();
  const siblings: ExtensionModuleDescriptor[] = [];
  for (const candidate of catalog.extensions.value) {
    if (candidate.manifest === null) continue;
    if (tabArtworkGroupKey(candidate.manifest) !== artwork.groupKey) continue;
    if (seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    siblings.push(candidate);
  }
  return siblings;
});

const compactLabel = computed(() => {
  const current = extensionModule.value;
  const manifest = current?.manifest;
  if (!showArtwork.value || current?.artworkOverrideUrl || manifest === null || manifest === undefined) {
    return '';
  }
  return (
    compactTabLabel(
      displayTitle.value,
      manifest.name,
      brandSiblings.value.map((candidate) => candidate.name),
    ) ?? ''
  );
});

function markArtworkFailed(): void {
  artworkFailed.value = true;
}

function close(event: MouseEvent | PointerEvent): void {
  event.preventDefault();
  event.stopPropagation();
  api.value?.close();
}
</script>

<template>
  <div
    class="lattice-tab"
    :class="{
      'lattice-tab--active': active,
      'lattice-tab--artwork': showArtwork,
      'lattice-tab--artwork-band': artworkBand,
      'lattice-tab--artwork-full': artworkFull,
    }"
    :data-module-family="family"
    :data-panel-instance="panelId"
    :data-artwork-layout="showArtwork ? artworkLayout : undefined"
    :title="displayTitle"
  >
    <span class="lattice-tab__wash" :style="{ background: `var(--nai-module-${family}-surface)` }" />
    <span class="lattice-tab__accent" :style="{ background: accent }" />
    <span class="lattice-tab__mark" :style="{ background: accent }" aria-hidden="true" />
    <span v-if="showArtwork && artworkUrl" class="lattice-tab__art" aria-hidden="true">
      <img
        ref="artImg"
        class="nai-tab-artwork"
        :src="artworkUrl"
        alt=""
        draggable="false"
        @load="readArtworkAspect"
        @error="markArtworkFailed"
      />
    </span>
    <span class="lattice-tab__title" :class="{ 'lattice-tab__title--visually-hidden': showArtwork && !artworkFull }">{{ displayTitle }}</span>
    <span v-if="showArtwork && compactLabel" class="lattice-tab__art-label" aria-hidden="true">{{ compactLabel }}</span>
    <span
      v-if="panelFinding"
      class="lattice-tab__attention"
      :class="`lattice-tab__attention--${panelFinding.severity}`"
      role="img"
      :aria-label="`${panelFinding.severity}: ${panelFinding.title}`"
      :title="`${panelFinding.title}: ${panelFinding.detail}`"
    />
    <button
      v-if="closeVisible"
      type="button"
      class="lattice-tab__close"
      :aria-label="`Close ${displayTitle}`"
      title="Close module"
      @pointerdown.stop.prevent
      @click="close"
    >
      <svg viewBox="0 0 8 8" aria-hidden="true" focusable="false">
        <path d="M1 1 L7 7 M7 1 L1 7" />
      </svg>
    </button>
  </div>
</template>

<style scoped>
.lattice-tab {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 340px;
  height: 100%;
  padding: 0 10px;
  color: inherit;
  font-family: var(--nai-font-ui);
  font-size: var(--nai-font-size);
  letter-spacing: 0.1px;
}

.lattice-tab__wash {
  position: absolute;
  inset: 0;
  opacity: 0;
  pointer-events: none;
  transition: opacity var(--nai-motion-tab) var(--nai-ease-out);
}

.lattice-tab__accent {
  position: absolute;
  z-index: 1;
  inset: auto 0 0;
  height: 2px;
  opacity: 0;
  pointer-events: none;
  transition: opacity var(--nai-motion-hover) var(--nai-ease-out);
}

.lattice-tab--active .lattice-tab__wash {
  opacity: 0.9;
}

.lattice-tab--active .lattice-tab__accent {
  opacity: 1;
}

[data-nai-active-tab="underline"] .lattice-tab__wash {
  opacity: 0;
}

.lattice-tab__mark {
  position: relative;
  flex: 0 0 auto;
  width: 5px;
  height: 12px;
  opacity: 0.55;
  transition: opacity var(--nai-motion-hover) var(--nai-ease-out);
}

.lattice-tab--active .lattice-tab__mark {
  opacity: 1;
}

/* Attention dot: the owning module carries the measured condition. */
.lattice-tab__attention {
  position: relative;
  flex: 0 0 auto;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--nai-bad);
}

.lattice-tab__attention--warning {
  background: var(--nai-warn);
}

.lattice-tab__attention--notice {
  background: var(--nai-dim);
}

.lattice-tab--artwork {
  gap: var(--nai-tab-artwork-gap, 6px);
}

/*
 * Compact wordmark contract: the vendor asset keeps its original bytes; only
 * the rendered box is reduced. Height is configurable (16–24px) and width uses
 * the 5:1 tab-artwork box. Pointer events stay on the Dockview tab so reorder,
 * docking and group drag behave exactly as before.
 */
.lattice-tab__art {
  position: relative;
  display: flex;
  align-items: center;
  flex: 0 0 auto;
  width: var(--nai-tab-artwork-width, calc(var(--nai-tab-artwork-height, 20px) * 5));
  height: var(--nai-tab-artwork-height, 20px);
  pointer-events: none;
}

.lattice-tab__art img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
  object-position: left center;
  flex-shrink: 0;
  pointer-events: none;
  user-select: none;
}

/*
 * Full-width band for tall lockups (intrinsic ratio below 3.6:1). The verified
 * source fills the tab edge-to-edge with a bottom anchor that keeps the
 * wordmark visible; the bytes are not resized or rewritten. Text, mark and
 * close stay above the artwork so the tab remains operable and accessible.
 */
.lattice-tab--artwork-band {
  min-width: 300px;
  padding-left: 12px;
  overflow: hidden;
}

.lattice-tab--artwork-band .lattice-tab__wash {
  display: none;
}

.lattice-tab--artwork-band .lattice-tab__mark {
  z-index: 3;
}

.lattice-tab--artwork-band .lattice-tab__art {
  position: absolute;
  inset: 0;
  z-index: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
}

.lattice-tab--artwork-band .lattice-tab__art img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: center bottom;
}

.lattice-tab--artwork-band .lattice-tab__art::after {
  content: '';
  position: absolute;
  inset: 0;
  pointer-events: none;
  background:
    linear-gradient(
      90deg,
      color-mix(in srgb, var(--nai-bg) 74%, transparent) 0%,
      transparent 26%,
      transparent 68%,
      color-mix(in srgb, var(--nai-bg) 84%, transparent) 100%
    ),
    linear-gradient(
      0deg,
      color-mix(in srgb, var(--nai-bg) 56%, transparent) 0%,
      transparent 48%
    );
}

.lattice-tab--artwork-band .lattice-tab__title,
.lattice-tab--artwork-band .lattice-tab__art-label,
.lattice-tab--artwork-band .lattice-tab__attention,
.lattice-tab--artwork-band .lattice-tab__close {
  z-index: 2;
}

.lattice-tab--artwork-band .lattice-tab__close {
  margin-left: auto;
  background: color-mix(in srgb, var(--nai-bg) 58%, transparent);
}

/*
 * First-party full artwork: preserve the whole design (hero face + name) and
 * center it in the tab. `contain` never crops; the tab grows only enough for
 * the lockup, the close control and the family mark.
 */
.lattice-tab--artwork-full {
  min-width: 170px;
  padding-left: 10px;
  overflow: hidden;
}

.lattice-tab--artwork-full .lattice-tab__wash {
  display: none;
}

.lattice-tab--artwork-full .lattice-tab__mark {
  z-index: 3;
}

.lattice-tab--artwork-full .lattice-tab__art {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: auto;
  height: 100%;
  max-width: 240px;
  margin-right: auto;
  margin-left: auto;
  overflow: hidden;
}

.lattice-tab--artwork-full .lattice-tab__art img {
  width: auto;
  height: 100%;
  object-fit: contain;
  object-position: center;
}

.lattice-tab--artwork-full .lattice-tab__title,
.lattice-tab--artwork-full .lattice-tab__art-label,
.lattice-tab--artwork-full .lattice-tab__attention,
.lattice-tab--artwork-full .lattice-tab__close {
  z-index: 2;
}

.lattice-tab--artwork-full .lattice-tab__close {
  margin-left: 0;
}

.lattice-tab--artwork-full .lattice-tab__title {
  max-width: 150px;
  color: var(--nai-fg);
  font-size: 10px;
  letter-spacing: 0.2px;
}

.lattice-tab__art-label {
  position: relative;
  flex: 0 0 auto;
  min-width: 0;
  max-width: 92px;
  overflow: hidden;
  color: var(--nai-muted);
  font-family: var(--nai-font-mono);
  font-size: 8.5px;
  letter-spacing: 0.45px;
  text-overflow: ellipsis;
  text-transform: uppercase;
  white-space: nowrap;
}

.lattice-tab__title {
  position: relative;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* The text title remains the accessible name even when the wordmark is shown. */
.lattice-tab__title--visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  border: 0;
  clip-path: inset(50%);
  white-space: nowrap;
}

.lattice-tab__close {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 16px;
  height: 16px;
  margin-left: 2px;
  padding: 0;
  border: 0;
  border-radius: 2px;
  background: transparent;
  color: var(--nai-muted);
  opacity: 0;
  transition:
    opacity var(--nai-motion-hover) var(--nai-ease-out),
    background-color var(--nai-motion-press) var(--nai-ease-out),
    color var(--nai-motion-press) var(--nai-ease-out);
}

.lattice-tab:hover .lattice-tab__close,
.lattice-tab--active .lattice-tab__close,
.lattice-tab__close:focus-visible {
  opacity: 1;
}

.lattice-tab__close:hover {
  background: var(--nai-hover);
  color: var(--nai-fg);
}

.lattice-tab__close:active {
  transform: translateY(1px);
}

.lattice-tab__close svg {
  width: 8px;
  height: 8px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.2;
}

@media (hover: none) {
  .lattice-tab__close {
    opacity: 0.7;
  }
}
</style>
