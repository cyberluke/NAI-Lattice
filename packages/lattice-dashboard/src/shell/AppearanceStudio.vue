<script setup lang="ts">
/**
 * Layout & Appearance studio.
 *
 * Every control mutates the real document / Dockview instance; there are no
 * preview-only sliders. Appearance and layout persistence are independent.
 */
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { APP_CONTEXT_KEY } from '../app-context';
import { appearanceController, defaultStorage, type NamedAppearancePreset } from '../theme/appearance';
import {
  APPEARANCE_PRESETS,
  MODULE_FAMILIES,
  MODULE_FAMILY_LABELS,
  SAIGON_COLOR_LABELS,
  SAIGON_COLOR_ORDER,
  SEMANTIC_COLOR_LABELS,
  SEMANTIC_COLOR_ORDER,
  type AppearanceSettings,
  type Density,
  type HeaderPosition,
  type ModuleFamily,
  type SaigonColorKey,
  type SemanticColours,
} from '../theme/saigon';
import { LayoutLibrary, type NamedLayout } from '../workspace/library';

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ close: [] }>();

const context = inject(APP_CONTEXT_KEY);
if (context === undefined) throw new Error('appearance context is missing');

const settings = appearanceController.settings;
const workspace = ref(context.workspacePersistence);
const library = new LayoutLibrary(defaultStorage());
const savedLayouts = ref<NamedLayout[]>([...library.list()]);
const savedAppearance = computed<readonly NamedAppearancePreset[]>(
  () => appearanceController.state.value.presets,
);
const libraryNotice = ref<string | null>(library.notice);
const layoutName = ref('');
const appearanceName = ref('');
const status = ref<{ tone: 'ok' | 'bad' | 'info'; text: string } | null>(null);
const confirmLayoutReset = ref(false);
const closeButton = ref<HTMLButtonElement | null>(null);
const themeFile = ref<HTMLInputElement | null>(null);
const layoutFile = ref<HTMLInputElement | null>(null);
let statusTimer: ReturnType<typeof setTimeout> | null = null;
let resetTimer: ReturnType<typeof setTimeout> | null = null;

const geometry = computed(() => settings.value.geometry);
const tabs = computed(() => settings.value.tabs);
const dnd = computed(() => settings.value.dnd);
const floating = computed(() => settings.value.floating);

function setStatus(text: string, tone: 'ok' | 'bad' | 'info' = 'info'): void {
  status.value = { tone, text };
  if (statusTimer !== null) clearTimeout(statusTimer);
  statusTimer = setTimeout(() => {
    statusTimer = null;
    status.value = null;
  }, 7000);
}

function refreshLayouts(): void {
  savedLayouts.value = [...library.list()];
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
    if (!open) return;
    workspace.value = context.workspacePersistence;
    refreshLayouts();
    void nextTick(() => closeButton.value?.focus());
  },
);

onMounted(() => {
  if (typeof window !== 'undefined') window.addEventListener('keydown', onKeydown);
});
onBeforeUnmount(() => {
  if (typeof window !== 'undefined') window.removeEventListener('keydown', onKeydown);
  if (statusTimer !== null) clearTimeout(statusTimer);
  if (resetTimer !== null) clearTimeout(resetTimer);
});

/* ---------------------------------------------------------------- colours */

function setPalette(key: SaigonColorKey, event: Event): void {
  appearanceController.setPaletteColor(key, (event.target as HTMLInputElement).value);
}

function setSemantic(key: keyof SemanticColours, event: Event): void {
  appearanceController.setSemanticColor(key, (event.target as HTMLInputElement).value);
}

function setFamily(family: ModuleFamily, event: Event): void {
  appearanceController.setModuleFamily(family, {
    accent: (event.target as HTMLInputElement).value,
  });
}

function setChart(index: number, event: Event): void {
  appearanceController.setChartColour(index, (event.target as HTMLInputElement).value);
}

/* --------------------------------------------------------------- geometry */

function setGeometryNumber(
  key: 'gapPx' | 'paddingPx' | 'tabHeightPx' | 'tabRadiusPx' | 'groupRadiusPx' | 'fontSizePx',
  event: Event,
): void {
  const value = Number((event.target as HTMLInputElement).value);
  if (Number.isFinite(value)) appearanceController.setGeometry({ [key]: value });
}

function setDensity(density: Density): void {
  appearanceController.setDensity(density);
}

function setHeaderPosition(event: Event): void {
  const value = (event.target as HTMLSelectElement).value as HeaderPosition;
  appearanceController.setTabs({ headerPosition: value });
}

function setOutline(event: Event): void {
  appearanceController.setTabs({ outlineIntensity: Number((event.target as HTMLInputElement).value) });
}

function setActiveStyle(style: AppearanceSettings['tabs']['activeStyle']): void {
  appearanceController.setTabs({ activeStyle: style });
}

function setTabAnimation(enabled: boolean): void {
  appearanceController.setDnd({ tabAnimation: enabled ? 'smooth' : 'default' });
}

function setIndicator(indicator: AppearanceSettings['dnd']['tabIndicator']): void {
  appearanceController.setDnd({ tabIndicator: indicator });
}

function setOverlayOpacity(event: Event): void {
  appearanceController.setDnd({ overlayOpacity: Number((event.target as HTMLInputElement).value) });
}

function setGhostScale(event: Event): void {
  appearanceController.setDnd({ ghostScale: Number((event.target as HTMLInputElement).value) });
}

function setShadow(event: Event): void {
  appearanceController.setFloating({
    shadowIntensity: Number((event.target as HTMLInputElement).value),
  });
}

function setBorderWidth(event: Event): void {
  appearanceController.setFloating({
    borderWidthPx: Number((event.target as HTMLInputElement).value),
  });
}

function setTitlebarTone(tone: AppearanceSettings['floating']['titlebarTone']): void {
  appearanceController.setFloating({ titlebarTone: tone });
}

function setCloseButtons(event: Event): void {
  appearanceController.setTabs({ closeButtons: (event.target as HTMLInputElement).checked });
}

function setTabDividers(event: Event): void {
  appearanceController.setTabs({ tabDividers: (event.target as HTMLInputElement).checked });
}

function setGraphicalTitles(event: Event): void {
  appearanceController.setTabs({
    graphicalTitles: (event.target as HTMLInputElement).checked,
  });
}

function setGraphicalTitleScale(event: Event): void {
  const value = Number((event.target as HTMLInputElement).value);
  if (Number.isFinite(value)) appearanceController.setTabs({ graphicalTitleScale: value });
}

function setGraphicalTitleMaxWidth(event: Event): void {
  const value = Number((event.target as HTMLInputElement).value);
  if (Number.isFinite(value)) {
    appearanceController.setTabs({ graphicalTitleMaxWidthPx: value });
  }
}

function setGraphicalTitleGap(event: Event): void {
  const value = Number((event.target as HTMLInputElement).value);
  if (Number.isFinite(value)) appearanceController.setTabs({ graphicalTitleGapPx: value });
}

function setReducedMotion(event: Event): void {
  appearanceController.setDnd({ reducedMotion: (event.target as HTMLInputElement).checked });
}

/* --------------------------------------------------------------- presets */

function applyPreset(id: string): void {
  appearanceController.applyPreset(id);
  setStatus(`Applied ${APPEARANCE_PRESETS.find((preset) => preset.id === id)?.name ?? id}.`, 'ok');
}

function saveAppearance(): void {
  const preset = appearanceController.saveNamedPreset(appearanceName.value);
  appearanceName.value = '';
  setStatus(`Saved appearance preset “${preset.name}”.`, 'ok');
}

function applyNamed(id: string): void {
  appearanceController.applyNamedPreset(id);
  setStatus('Appearance preset applied.', 'ok');
}

function deleteNamed(id: string): void {
  appearanceController.deleteNamedPreset(id);
  setStatus('Appearance preset removed.', 'info');
}

function resetAppearance(): void {
  appearanceController.reset();
  setStatus('Appearance reset to canonical Saigon. The workspace layout is untouched.', 'ok');
}

async function copyTheme(): Promise<void> {
  const json = appearanceController.exportJson();
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
      await navigator.clipboard.writeText(json);
      setStatus('Theme JSON copied to the clipboard.', 'ok');
      return;
    }
  } catch {
    // Clipboard permission is optional; fall through to the textarea fallback.
  }
  try {
    const area = document.createElement('textarea');
    area.value = json;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    const copied = document.execCommand('copy');
    area.remove();
    setStatus(copied ? 'Theme JSON copied to the clipboard.' : 'Copy was blocked by the host.', copied ? 'ok' : 'bad');
  } catch {
    setStatus('Copy was blocked by the host.', 'bad');
  }
}

function downloadText(filename: string, text: string): void {
  try {
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
    URL.revokeObjectURL(url);
  } catch {
    setStatus('The host blocked the download.', 'bad');
  }
}

function downloadTheme(): void {
  downloadText('nai-lattice-theme.json', appearanceController.exportJson());
  setStatus('Theme JSON downloaded.', 'ok');
}

async function importTheme(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (file === undefined) return;
  const text = await file.text();
  const error = appearanceController.importJson(text);
  setStatus(error ?? 'Theme imported.', error === null ? 'ok' : 'bad');
}

function openThemeFile(): void {
  themeFile.value?.click();
}

/* --------------------------------------------------------------- layout */

function saveLayout(): void {
  const layout = workspace.value?.snapshot?.() ?? null;
  if (layout === null) {
    setStatus('The workspace is not ready yet.', 'bad');
    return;
  }
  const entry = library.save(layoutName.value, layout);
  if (entry === null) {
    setStatus('Dockview rejected the current layout.', 'bad');
    return;
  }
  layoutName.value = '';
  refreshLayouts();
  setStatus(`Saved layout “${entry.name}”.`, 'ok');
}

function restoreLayout(entry: NamedLayout): void {
  const restore = workspace.value?.restore;
  if (restore === undefined) {
    setStatus('The workspace is not ready yet.', 'bad');
    return;
  }
  const error = restore(entry.layout);
  setStatus(error ?? `Restored “${entry.name}”.`, error === null ? 'ok' : 'bad');
}

function deleteLayout(entry: NamedLayout): void {
  library.delete(entry.id);
  refreshLayouts();
  setStatus(`Removed “${entry.name}”.`, 'info');
}

function exportLayout(entry: NamedLayout): void {
  const json = library.exportOne(entry.id);
  if (json === null) {
    setStatus('Layout export failed.', 'bad');
    return;
  }
  downloadText(`${entry.name.replace(/[^\w.-]+/g, '-').toLowerCase()}.layout.json`, json);
  setStatus(`Exported “${entry.name}”.`, 'ok');
}

function exportAllLayouts(): void {
  downloadText('nai-lattice-layouts.json', library.exportAll());
  setStatus('Layout library exported.', 'ok');
}

async function importLayouts(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (file === undefined) return;
  const result = library.importJson(await file.text());
  refreshLayouts();
  setStatus(result.error ?? `Imported ${result.imported} layout(s).`, result.error === null ? 'ok' : 'bad');
}

function openLayoutFile(): void {
  layoutFile.value?.click();
}

function armLayoutReset(): void {
  confirmLayoutReset.value = true;
  if (resetTimer !== null) clearTimeout(resetTimer);
  resetTimer = setTimeout(() => {
    resetTimer = null;
    confirmLayoutReset.value = false;
  }, 8000);
}

function cancelLayoutReset(): void {
  confirmLayoutReset.value = false;
  if (resetTimer !== null) clearTimeout(resetTimer);
  resetTimer = null;
}

function resetLayout(): void {
  const reset = workspace.value?.reset;
  cancelLayoutReset();
  if (reset === undefined) {
    setStatus('The workspace is not ready yet.', 'bad');
    return;
  }
  reset();
  setStatus('Canonical workspace restored. Appearance is untouched.', 'ok');
}
</script>

<template>
  <Transition name="nai-fade">
    <div v-if="open" class="studio-overlay" @click.self="close">
      <Transition name="nai-surface" appear>
        <section class="studio" role="dialog" aria-modal="true" aria-label="Layout and appearance">
          <header class="studio-header">
            <div class="studio-title">
              <span class="studio-kicker">SAIGON DESIGN SYSTEM</span>
              <strong>LAYOUT &amp; APPEARANCE</strong>
              <span class="studio-sub">
                Appearance · {{ settings.name }} · Layout v4 · independent persistence
              </span>
            </div>
            <div class="studio-header-actions">
              <button type="button" class="studio-button" @click="copyTheme">COPY THEME JSON</button>
              <button ref="closeButton" type="button" class="studio-button" aria-label="Close layout and appearance" @click="close">
                CLOSE
              </button>
            </div>
          </header>

          <div v-if="status !== null" class="studio-status" :class="`studio-status--${status.tone}`" role="status">
            {{ status.text }}
          </div>

          <div class="studio-scroll nai-scroll">
            <section class="studio-section">
              <h3>LAYOUT</h3>
              <div class="studio-row">
                <label>Density</label>
                <div class="segmented" role="group" aria-label="Workspace density">
                  <button type="button" :class="{ 'is-active': geometry.density === 'compact' }" @click="setDensity('compact')">COMPACT</button>
                  <button type="button" :class="{ 'is-active': geometry.density === 'comfortable' }" @click="setDensity('comfortable')">COMFORTABLE</button>
                </div>
              </div>
              <div class="studio-row">
                <label for="studio-gap">Panel gap <span class="studio-value">{{ geometry.gapPx }}px</span></label>
                <input id="studio-gap" type="range" min="0" max="16" step="1" :value="geometry.gapPx" @input="setGeometryNumber('gapPx', $event)" />
              </div>
              <div class="studio-row">
                <label for="studio-padding">Workspace padding <span class="studio-value">{{ geometry.paddingPx }}px</span></label>
                <input id="studio-padding" type="range" min="0" max="28" step="1" :value="geometry.paddingPx" @input="setGeometryNumber('paddingPx', $event)" />
              </div>
              <div class="studio-row">
                <label for="studio-tab-height">Tab height <span class="studio-value">{{ geometry.tabHeightPx }}px</span></label>
                <input id="studio-tab-height" type="range" min="26" max="52" step="1" :value="geometry.tabHeightPx" @input="setGeometryNumber('tabHeightPx', $event)" />
              </div>
              <div class="studio-row">
                <label for="studio-font">Base font size <span class="studio-value">{{ geometry.fontSizePx }}px</span></label>
                <input id="studio-font" type="range" min="10" max="16" step="0.5" :value="geometry.fontSizePx" @input="setGeometryNumber('fontSizePx', $event)" />
              </div>
            </section>

            <section class="studio-section">
              <h3>GEOMETRY &amp; TABS</h3>
              <div class="studio-row">
                <label for="studio-tab-radius">Tab radius <span class="studio-value">{{ geometry.tabRadiusPx }}px</span></label>
                <input id="studio-tab-radius" type="range" min="0" max="12" step="1" :value="geometry.tabRadiusPx" @input="setGeometryNumber('tabRadiusPx', $event)" />
              </div>
              <div class="studio-row">
                <label for="studio-group-radius">Group radius <span class="studio-value">{{ geometry.groupRadiusPx }}px</span></label>
                <input id="studio-group-radius" type="range" min="0" max="16" step="1" :value="geometry.groupRadiusPx" @input="setGeometryNumber('groupRadiusPx', $event)" />
              </div>
              <div class="studio-row">
                <label>Active tab</label>
                <div class="segmented" role="group" aria-label="Active tab treatment">
                  <button type="button" :class="{ 'is-active': tabs.activeStyle === 'underline' }" @click="setActiveStyle('underline')">UNDERLINE</button>
                  <button type="button" :class="{ 'is-active': tabs.activeStyle === 'fill' }" @click="setActiveStyle('fill')">FILL</button>
                  <button type="button" :class="{ 'is-active': tabs.activeStyle === 'accent' }" @click="setActiveStyle('accent')">ACCENT</button>
                </div>
              </div>
              <div class="studio-row">
                <label for="studio-header-position">Tab strip placement</label>
                <select id="studio-header-position" :value="tabs.headerPosition" @change="setHeaderPosition">
                  <option value="top">Top</option>
                  <option value="bottom">Bottom</option>
                  <option value="left">Left</option>
                  <option value="right">Right</option>
                </select>
              </div>
              <div class="studio-row">
                <label for="studio-outline">Group outline intensity <span class="studio-value">{{ Math.round(tabs.outlineIntensity * 100) }}%</span></label>
                <input id="studio-outline" type="range" min="0" max="1" step="0.05" :value="tabs.outlineIntensity" @input="setOutline" />
              </div>
              <div class="studio-row studio-row--inline">
                <label for="studio-close">Tab close actions</label>
                <input
                  id="studio-close"
                  type="checkbox"
                  :checked="tabs.closeButtons"
                  @change="setCloseButtons"
                />
              </div>
              <div class="studio-row studio-row--inline">
                <label for="studio-dividers">Tab dividers</label>
                <input
                  id="studio-dividers"
                  type="checkbox"
                  :checked="tabs.tabDividers"
                  @change="setTabDividers"
                />
              </div>
              <p class="studio-note">
                Group titles are Dockview tab titles; a per-group hidden title is not exposed by the installed 8.9.1 API, so it is not offered here.
              </p>
            </section>

            <section class="studio-section">
              <h3>TAB BRANDING</h3>
              <div class="studio-row studio-row--inline">
                <label for="studio-graphical-titles">Graphical wordmarks</label>
                <input
                  id="studio-graphical-titles"
                  type="checkbox"
                  :checked="tabs.graphicalTitles"
                  @change="setGraphicalTitles"
                />
              </div>
              <div class="studio-row">
                <label for="studio-wordmark-scale">Wordmark scale <span class="studio-value">{{ tabs.graphicalTitleScale.toFixed(2) }}×</span></label>
                <input id="studio-wordmark-scale" type="range" min="0.5" max="1.2" step="0.05" :value="tabs.graphicalTitleScale" @input="setGraphicalTitleScale" />
              </div>
              <div class="studio-row">
                <label for="studio-wordmark-max-width">Wordmark max width <span class="studio-value">{{ Math.round(tabs.graphicalTitleMaxWidthPx) }}px</span></label>
                <input id="studio-wordmark-max-width" type="range" min="40" max="220" step="2" :value="tabs.graphicalTitleMaxWidthPx" @input="setGraphicalTitleMaxWidth" />
              </div>
              <div class="studio-row">
                <label for="studio-wordmark-gap">Wordmark spacing <span class="studio-value">{{ Math.round(tabs.graphicalTitleGapPx) }}px</span></label>
                <input id="studio-wordmark-gap" type="range" min="0" max="14" step="1" :value="tabs.graphicalTitleGapPx" @input="setGraphicalTitleGap" />
              </div>
              <p class="studio-note">
                Wordmarks come only from signed modules with verified artwork; the accessible text title remains the fallback. Multi-module products keep a compact identifier beside the wordmark.
              </p>
            </section>

            <section class="studio-section">
              <h3>DRAG &amp; MOTION</h3>
              <div class="studio-row studio-row--inline">
                <label for="studio-smooth">Smooth tab movement</label>
                <input
                  id="studio-smooth"
                  type="checkbox"
                  :checked="dnd.tabAnimation === 'smooth'"
                  @change="setTabAnimation(($event.target as HTMLInputElement).checked)"
                />
              </div>
              <div class="studio-row">
                <label>Drop indicator</label>
                <div class="segmented" role="group" aria-label="Drop indicator style">
                  <button type="button" :class="{ 'is-active': dnd.tabIndicator === 'line' }" @click="setIndicator('line')">LINE</button>
                  <button type="button" :class="{ 'is-active': dnd.tabIndicator === 'fill' }" @click="setIndicator('fill')">FILL</button>
                </div>
              </div>
              <div class="studio-row">
                <label for="studio-overlay">Drop overlay opacity <span class="studio-value">{{ Math.round(dnd.overlayOpacity * 100) }}%</span></label>
                <input id="studio-overlay" type="range" min="0.02" max="0.5" step="0.02" :value="dnd.overlayOpacity" @input="setOverlayOpacity" />
              </div>
              <div class="studio-row">
                <label for="studio-ghost">Drag preview scale <span class="studio-value">{{ dnd.ghostScale.toFixed(2) }}×</span></label>
                <input id="studio-ghost" type="range" min="0.9" max="1.15" step="0.01" :value="dnd.ghostScale" @input="setGhostScale" />
              </div>
              <div class="studio-row studio-row--inline">
                <label for="studio-reduced">Reduced motion</label>
                <input
                  id="studio-reduced"
                  type="checkbox"
                  :checked="dnd.reducedMotion"
                  @change="setReducedMotion"
                />
              </div>
              <p class="studio-note">
                The OS reduced-motion preference is always respected; tab reorder falls back to Dockview's instantaneous mode.
              </p>
            </section>

            <section class="studio-section">
              <h3>FLOATING GROUPS</h3>
              <div class="studio-row">
                <label for="studio-shadow">Shadow intensity <span class="studio-value">{{ Math.round(floating.shadowIntensity * 100) }}%</span></label>
                <input id="studio-shadow" type="range" min="0" max="1" step="0.05" :value="floating.shadowIntensity" @input="setShadow" />
              </div>
              <div class="studio-row">
                <label for="studio-border">Border width <span class="studio-value">{{ floating.borderWidthPx }}px</span></label>
                <input id="studio-border" type="range" min="0" max="4" step="1" :value="floating.borderWidthPx" @input="setBorderWidth" />
              </div>
              <div class="studio-row">
                <label>Titlebar tone</label>
                <div class="segmented" role="group" aria-label="Floating titlebar tone">
                  <button type="button" :class="{ 'is-active': floating.titlebarTone === 'panel' }" @click="setTitlebarTone('panel')">PANEL</button>
                  <button type="button" :class="{ 'is-active': floating.titlebarTone === 'accent' }" @click="setTitlebarTone('accent')">ACCENT</button>
                </div>
              </div>
            </section>

            <section class="studio-section">
              <h3>SAIGON PRIMITIVES</h3>
              <p class="studio-note">All fifteen canonical colours are live tokens. #EBC201 is Vietnam luxury gold.</p>
              <div class="palette-grid">
                <label v-for="key in SAIGON_COLOR_ORDER" :key="key" class="palette-chip">
                  <input type="color" :value="settings.palette[key]" :aria-label="SAIGON_COLOR_LABELS[key]" @input="setPalette(key, $event)" />
                  <span class="palette-swatch" :style="{ background: settings.palette[key] }" />
                  <span class="palette-name">{{ SAIGON_COLOR_LABELS[key] }}</span>
                  <span class="palette-hex">{{ settings.palette[key] }}</span>
                </label>
              </div>
            </section>

            <section class="studio-section">
              <h3>SEMANTIC COLOURS</h3>
              <div class="colour-grid">
                <label v-for="key in SEMANTIC_COLOR_ORDER" :key="key" class="colour-row">
                  <span>{{ SEMANTIC_COLOR_LABELS[key] }}</span>
                  <input type="color" :value="settings.semantic[key]" :aria-label="SEMANTIC_COLOR_LABELS[key]" @input="setSemantic(key, $event)" />
                  <code>{{ settings.semantic[key] }}</code>
                </label>
              </div>
            </section>

            <section class="studio-section">
              <h3>MODULE IDENTITY</h3>
              <p class="studio-note">
                Identity accents mark tabs, outlines and catalog entries. They never encode health; coral and gold
                status colours remain reserved for measured state.
              </p>
              <div class="colour-grid colour-grid--families">
                <label v-for="family in MODULE_FAMILIES" :key="family" class="colour-row">
                  <span>{{ MODULE_FAMILY_LABELS[family] }}</span>
                  <input
                    type="color"
                    :value="settings.moduleFamilies[family].accent"
                    :aria-label="`${MODULE_FAMILY_LABELS[family]} accent`"
                    @input="setFamily(family, $event)"
                  />
                  <code>{{ settings.moduleFamilies[family].accent }}</code>
                </label>
              </div>
            </section>

            <section class="studio-section">
              <h3>CHART SERIES</h3>
              <div class="chart-grid">
                <label v-for="(colour, index) in settings.chartSeries" :key="index" class="chart-chip">
                  <input type="color" :value="colour" :aria-label="`Chart series ${index + 1}`" @input="setChart(index, $event)" />
                  <span class="palette-swatch" :style="{ background: colour }" />
                  <span class="palette-hex">{{ colour }}</span>
                </label>
              </div>
            </section>

            <section class="studio-section">
              <h3>APPEARANCE PRESETS</h3>
              <div class="preset-grid">
                <button
                  v-for="preset in APPEARANCE_PRESETS"
                  :key="preset.id"
                  type="button"
                  class="preset-card"
                  :class="{ 'is-active': settings.preset === preset.id }"
                  @click="applyPreset(preset.id)"
                >
                  <strong>{{ preset.name }}</strong>
                  <span>{{ preset.description }}</span>
                </button>
              </div>
              <div class="studio-inline-form">
                <input v-model="appearanceName" type="text" placeholder="Named appearance preset" aria-label="Named appearance preset name" />
                <button type="button" :disabled="appearanceName.trim().length === 0" @click="saveAppearance">SAVE PRESET</button>
              </div>
              <ul v-if="savedAppearance.length > 0" class="saved-list">
                <li v-for="preset in savedAppearance" :key="preset.id">
                  <span>{{ preset.name }}</span>
                  <span class="saved-meta">{{ preset.savedAt.slice(0, 16).replace('T', ' ') }}</span>
                  <button type="button" @click="applyNamed(preset.id)">APPLY</button>
                  <button type="button" @click="deleteNamed(preset.id)">DELETE</button>
                </li>
              </ul>
              <div class="studio-actions">
                <button type="button" @click="openThemeFile">IMPORT THEME</button>
                <button type="button" @click="downloadTheme">EXPORT THEME</button>
                <button type="button" class="studio-danger" @click="resetAppearance">RESET APPEARANCE</button>
              </div>
              <input ref="themeFile" type="file" accept="application/json,.json" class="studio-file" @change="importTheme" />
            </section>

            <section class="studio-section">
              <h3>NAMED WORKSPACE LAYOUTS</h3>
              <p class="studio-note">
                Layouts store panel identities, module versions, per-instance config and investigation state. Appearance
                is not stored in a layout.
              </p>
              <div class="studio-inline-form">
                <input v-model="layoutName" type="text" placeholder="Named workspace layout" aria-label="Named workspace layout" />
                <button type="button" :disabled="layoutName.trim().length === 0" @click="saveLayout">SAVE CURRENT</button>
              </div>
              <p v-if="libraryNotice !== null" class="studio-note studio-note--bad">{{ libraryNotice }}</p>
              <ul v-if="savedLayouts.length > 0" class="saved-list">
                <li v-for="entry in savedLayouts" :key="entry.id">
                  <span>{{ entry.name }}</span>
                  <span class="saved-meta">{{ entry.savedAt.slice(0, 16).replace('T', ' ') }}</span>
                  <button type="button" @click="restoreLayout(entry)">RESTORE</button>
                  <button type="button" @click="exportLayout(entry)">EXPORT</button>
                  <button type="button" @click="deleteLayout(entry)">DELETE</button>
                </li>
              </ul>
              <div class="studio-actions">
                <button type="button" @click="openLayoutFile">IMPORT LAYOUT</button>
                <button type="button" @click="exportAllLayouts">EXPORT LIBRARY</button>
                <button
                  v-if="!confirmLayoutReset"
                  type="button"
                  class="studio-danger"
                  @click="armLayoutReset"
                >
                  RESET LAYOUT
                </button>
                <template v-else>
                  <button type="button" class="studio-danger" @click="resetLayout">CONFIRM RESET</button>
                  <button type="button" @click="cancelLayoutReset">CANCEL</button>
                </template>
              </div>
              <input ref="layoutFile" type="file" accept="application/json,.json" class="studio-file" @change="importLayouts" />
            </section>

            <footer class="studio-footer">
              Appearance schema v1 · workspace schema v4 · both stored separately · extension iframes receive the same
              token contract.
            </footer>
          </div>
        </section>
      </Transition>
    </div>
  </Transition>
</template>

<style scoped>
.studio-overlay {
  position: fixed;
  inset: 0;
  z-index: 95;
  display: flex;
  justify-content: flex-end;
  background: rgba(3, 6, 9, 0.58);
}

.studio {
  display: flex;
  flex-direction: column;
  width: min(500px, 94vw);
  height: 100%;
  border-left: 1px solid color-mix(in srgb, var(--nai-module-host) 40%, var(--nai-line-strong));
  background: var(--nai-panel);
  box-shadow: var(--nai-shadow);
}

.studio-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--nai-space-5);
  padding: var(--nai-space-4) var(--nai-space-5);
  border-bottom: 1px solid var(--nai-line);
  border-top: 2px solid var(--nai-module-host);
  background: var(--nai-header-bg);
}

.studio-title {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 2px;
}

.studio-kicker {
  color: var(--nai-module-beehive);
  font-family: var(--nai-font-mono);
  font-size: 8px;
  letter-spacing: 1.1px;
}

.studio-title strong {
  color: var(--nai-fg);
  font-size: var(--nai-font-size-sm);
  letter-spacing: 0.7px;
}

.studio-sub {
  color: var(--nai-dim);
  font-size: var(--nai-font-size-xs);
}

.studio-header-actions {
  display: flex;
  flex: 0 0 auto;
  gap: var(--nai-space-2);
}

.studio-button,
.studio-actions button,
.studio-inline-form button,
.saved-list button {
  height: 22px;
  padding: 0 7px;
  border: 1px solid var(--nai-line-strong);
  border-radius: var(--nai-tab-radius);
  background: transparent;
  color: var(--nai-muted);
  font-family: var(--nai-font-ui);
  font-size: 9px;
  letter-spacing: 0.4px;
  white-space: nowrap;
}

.studio-button:hover,
.studio-actions button:hover,
.studio-inline-form button:hover:not(:disabled),
.saved-list button:hover {
  border-color: var(--nai-module-host);
  color: var(--nai-module-host);
  background: var(--nai-hover);
}

.studio-header-actions .studio-button:first-child {
  border-color: color-mix(in srgb, var(--nai-module-beehive) 65%, var(--nai-line-strong));
  color: var(--nai-module-beehive);
}

.studio-status {
  padding: 5px var(--nai-space-5);
  border-bottom: 1px solid var(--nai-line);
  font-size: var(--nai-font-size-xs);
}

.studio-status--ok {
  color: var(--nai-ok);
  background: var(--nai-accent-bg);
}

.studio-status--bad {
  color: var(--nai-bad);
}

.studio-status--info {
  color: var(--nai-muted);
}

.studio-scroll {
  flex: 1 1 auto;
  min-height: 0;
  padding: var(--nai-space-4) var(--nai-space-5) 24px;
}

.studio-section {
  padding: var(--nai-space-4) 0 var(--nai-space-5);
  border-bottom: 1px solid var(--nai-line);
}

.studio-section h3 {
  margin-bottom: var(--nai-space-4);
  color: var(--nai-muted);
  font-family: var(--nai-font-ui);
  font-size: 9px;
  font-weight: 600;
  letter-spacing: 0.9px;
}

.studio-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 180px;
  align-items: center;
  gap: var(--nai-space-4);
  margin-bottom: var(--nai-space-3);
}

.studio-row--inline {
  grid-template-columns: minmax(0, 1fr) auto;
}

.studio-row label {
  color: var(--nai-fg-soft);
  font-size: var(--nai-font-size-xs);
}

.studio-value {
  color: var(--nai-muted);
  font-family: var(--nai-font-mono);
}

.studio-row input[type="range"] {
  width: 100%;
  accent-color: var(--nai-module-host);
}

.studio-row input[type="checkbox"] {
  width: 16px;
  height: 16px;
  accent-color: var(--nai-module-host);
}

.studio-row select,
.studio-inline-form input,
.studio-row input[type="text"] {
  height: 24px;
  padding: 0 6px;
  border: 1px solid var(--nai-line-strong);
  border-radius: var(--nai-tab-radius);
  background: var(--nai-panel-2);
  color: var(--nai-fg);
  font-family: var(--nai-font-ui);
  font-size: var(--nai-font-size-xs);
}

.studio-row select:focus-visible,
.studio-inline-form input:focus-visible {
  outline: 1px solid var(--nai-focus);
  outline-offset: 0;
}

.segmented {
  display: flex;
  gap: 2px;
  justify-content: flex-end;
}

.segmented button {
  height: 22px;
  padding: 0 6px;
  border: 1px solid var(--nai-line-strong);
  border-radius: var(--nai-tab-radius);
  background: transparent;
  color: var(--nai-muted);
  font-family: var(--nai-font-ui);
  font-size: 8.5px;
  letter-spacing: 0.3px;
}

.segmented button:hover {
  color: var(--nai-fg);
  border-color: var(--nai-module-host);
}

.segmented button.is-active {
  border-color: var(--nai-module-host);
  background: var(--nai-module-host-surface);
  color: var(--nai-fg);
}

.studio-note {
  margin-top: var(--nai-space-3);
  color: var(--nai-dim);
  font-size: var(--nai-font-size-xs);
  line-height: 1.5;
}

.studio-note--bad {
  color: var(--nai-bad);
}

.palette-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--nai-space-2);
}

.palette-chip {
  position: relative;
  display: grid;
  grid-template-columns: 22px minmax(0, 1fr);
  grid-template-rows: auto auto;
  align-items: center;
  gap: 0 6px;
  padding: 4px;
  border: 1px solid var(--nai-line);
  border-radius: var(--nai-tab-radius);
  cursor: pointer;
}

.palette-chip input,
.chart-chip input {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  opacity: 0;
  pointer-events: auto;
  cursor: pointer;
}

.palette-chip:hover {
  border-color: var(--nai-line-strong);
}

.colour-row input {
  position: absolute;
  width: 1px;
  height: 1px;
  opacity: 0;
  pointer-events: none;
}

.palette-swatch {
  grid-row: 1 / span 2;
  width: 22px;
  height: 22px;
  border: 1px solid var(--nai-line-strong);
  border-radius: 1px;
}

.palette-name {
  overflow: hidden;
  color: var(--nai-fg-soft);
  font-size: 8.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.palette-hex,
.colour-row code {
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
  font-size: 8px;
}

.colour-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 3px var(--nai-space-4);
}

.colour-grid--families {
  grid-template-columns: 1fr;
}

.colour-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 18px auto;
  align-items: center;
  gap: 5px;
  min-height: 24px;
  cursor: pointer;
}

.colour-row span {
  overflow: hidden;
  color: var(--nai-fg-soft);
  font-size: 9px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.colour-row input {
  position: static;
  width: 18px;
  height: 18px;
  padding: 0;
  border: 1px solid var(--nai-line-strong);
  border-radius: 1px;
  opacity: 1;
  pointer-events: auto;
  background: transparent;
}

.chart-grid {
  display: grid;
  grid-template-columns: repeat(5, 1fr);
  gap: var(--nai-space-2);
}

.chart-chip {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 2px;
  align-items: center;
  padding: 3px;
  border: 1px solid var(--nai-line);
  border-radius: var(--nai-tab-radius);
  cursor: pointer;
}

.chart-chip .palette-swatch {
  width: 100%;
  height: 14px;
}

.preset-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--nai-space-2);
}

.preset-card {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 6px 7px;
  border: 1px solid var(--nai-line);
  border-radius: var(--nai-tab-radius);
  background: var(--nai-panel-2);
  color: var(--nai-muted);
  text-align: left;
}

.preset-card strong {
  color: var(--nai-fg);
  font-size: 9.5px;
}

.preset-card span {
  color: var(--nai-dim);
  font-size: 8.5px;
  line-height: 1.4;
}

.preset-card:hover,
.preset-card.is-active {
  border-color: var(--nai-module-beehive);
}

.preset-card.is-active {
  background: var(--nai-module-beehive-surface);
}

.studio-inline-form {
  display: flex;
  gap: var(--nai-space-2);
  margin-top: var(--nai-space-3);
}

.studio-inline-form input {
  flex: 1 1 auto;
}

.studio-inline-form button:disabled {
  opacity: 0.35;
}

.saved-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: var(--nai-space-3) 0 0;
  padding: 0;
  list-style: none;
}

.saved-list li {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto auto;
  align-items: center;
  gap: var(--nai-space-2);
  padding: 3px 0;
  border-bottom: 1px solid var(--nai-line);
}

.saved-list li > span:first-child {
  overflow: hidden;
  color: var(--nai-fg-soft);
  font-size: 9px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.saved-meta {
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
  font-size: 8px;
}

.studio-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--nai-space-2);
  margin-top: var(--nai-space-3);
}

.studio-actions .studio-danger {
  border-color: color-mix(in srgb, var(--nai-bad) 55%, var(--nai-line-strong));
  color: var(--nai-bad);
}

.studio-actions .studio-danger:hover {
  border-color: var(--nai-bad);
  color: var(--nai-bad);
  background: color-mix(in srgb, var(--nai-bad) 10%, transparent);
}

.studio-file {
  position: absolute;
  width: 1px;
  height: 1px;
  opacity: 0;
  pointer-events: none;
}

.studio-footer {
  padding-top: var(--nai-space-4);
  color: var(--nai-dim);
  font-size: 8px;
  line-height: 1.5;
}

@media (max-width: 640px) {
  .palette-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .studio-row {
    grid-template-columns: minmax(0, 1fr) 130px;
  }

  .colour-grid {
    grid-template-columns: 1fr;
  }
}
</style>
