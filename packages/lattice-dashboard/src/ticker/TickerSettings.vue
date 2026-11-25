<script setup lang="ts">
/**
 * Global ticker settings and the global pause control.
 *
 * Every change goes through `tickerEngine.setConfig`, which normalizes, persists
 * and broadcasts the configuration to all dashboard windows. No module-level
 * copy of the settings exists.
 */

import { computed } from 'vue';
import {
  TICKER_CATEGORIES,
  TICKER_LIMITS,
  type TickerCategoryId,
} from './config';
import { tickerEngine, type TickerConfigPatch } from './engine';
import { useTickerConfig, useTickerRuntime } from './useTickerConfig';

const emit = defineEmits<{ (event: 'close'): void }>();

const config = useTickerConfig();
const runtime = useTickerRuntime();

const groups = computed(() => {
  const map = new Map<string, Array<{ id: TickerCategoryId; label: string }>>();
  for (const category of TICKER_CATEGORIES) {
    const entry = { id: category.id, label: category.label };
    const list = map.get(category.group);
    if (list === undefined) map.set(category.group, [entry]);
    else list.push(entry);
  }
  return [...map.entries()].map(([name, categories]) => ({ name, categories }));
});

const status = computed(() => {
  if (!config.value.enabled) return 'OFF';
  return runtime.value.paused ? 'PAUSED' : 'RUNNING';
});

function updateNumber(
  key: 'velocityPxPerSecond' | 'initialPauseMs' | 'endPauseMs' | 'resetIntervalMs' | 'minOverflowPx',
  event: Event,
): void {
  const target = event.target as HTMLInputElement | null;
  if (target === null) return;
  const value = Number.parseInt(target.value, 10);
  if (!Number.isFinite(value)) {
    target.value = String(config.value[key]);
    return;
  }
  tickerEngine.setConfig({ [key]: value } as TickerConfigPatch);
  // Reflect the normalized/clamped value back into the input.
  target.value = String(tickerEngine.getConfig()[key]);
}

function updateMode(event: Event): void {
  const target = event.target as HTMLSelectElement | null;
  if (target === null) return;
  tickerEngine.setConfig({ mode: target.value === 'interaction' ? 'interaction' : 'continuous' });
}

function updateReducedMotion(event: Event): void {
  const target = event.target as HTMLSelectElement | null;
  if (target === null) return;
  const value = target.value;
  tickerEngine.setConfig({
    reducedMotion: value === 'on' || value === 'off' ? value : 'system',
  });
}

function toggleEnabled(event: Event): void {
  const target = event.target as HTMLInputElement | null;
  if (target === null) return;
  tickerEngine.setConfig({ enabled: target.checked });
}

function toggleCategory(id: TickerCategoryId, event: Event): void {
  const target = event.target as HTMLInputElement | null;
  if (target === null) return;
  tickerEngine.setConfig({
    categories: { ...config.value.categories, [id]: target.checked },
  });
}

function togglePause(): void {
  tickerEngine.setGlobalPaused(!tickerEngine.isGlobalPaused());
}

function resetDefaults(): void {
  tickerEngine.resetConfig();
  tickerEngine.setGlobalPaused(false);
}
</script>

<template>
  <section class="ticker-settings" role="dialog" aria-label="Ticker engine settings">
    <header class="ticker-settings__head">
      <span class="ticker-settings__title">ticker engine</span>
      <span class="ticker-settings__status" :class="`ticker-settings__status--${status.toLowerCase()}`">
        {{ status }}
      </span>
      <span class="ticker-settings__count">{{ runtime.entries }} fields</span>
      <span class="ticker-settings__spacer" />
      <button type="button" class="ticker-settings__close" aria-label="Close ticker settings" @click="emit('close')">
        CLOSE
      </button>
    </header>

    <div class="ticker-settings__body">
      <div class="ticker-settings__row ticker-settings__row--primary">
        <label class="ticker-settings__check">
          <input type="checkbox" :checked="config.enabled" @change="toggleEnabled" />
          <span>Ticker enabled</span>
        </label>
        <button type="button" class="ticker-settings__pause" @click="togglePause">
          {{ runtime.paused ? 'RESUME ALL' : 'PAUSE ALL' }}
        </button>
      </div>
      <p class="ticker-settings__hint">
        Alt+Shift+P pauses or resumes every field. Settings persist for this user and every module inherits
        them.
      </p>

      <div class="ticker-settings__grid">
        <label class="ticker-settings__field">
          <span>Scroll velocity <em>px/s</em></span>
          <input
            type="number"
            inputmode="numeric"
            :min="TICKER_LIMITS.velocityPxPerSecond.min"
            :max="TICKER_LIMITS.velocityPxPerSecond.max"
            step="1"
            :value="config.velocityPxPerSecond"
            @change="updateNumber('velocityPxPerSecond', $event)"
          />
        </label>
        <label class="ticker-settings__field">
          <span>Initial pause <em>ms</em></span>
          <input
            type="number"
            inputmode="numeric"
            :min="TICKER_LIMITS.initialPauseMs.min"
            :max="TICKER_LIMITS.initialPauseMs.max"
            step="100"
            :value="config.initialPauseMs"
            @change="updateNumber('initialPauseMs', $event)"
          />
        </label>
        <label class="ticker-settings__field">
          <span>End pause <em>ms</em></span>
          <input
            type="number"
            inputmode="numeric"
            :min="TICKER_LIMITS.endPauseMs.min"
            :max="TICKER_LIMITS.endPauseMs.max"
            step="100"
            :value="config.endPauseMs"
            @change="updateNumber('endPauseMs', $event)"
          />
        </label>
        <label class="ticker-settings__field">
          <span>Reset interval <em>ms</em></span>
          <input
            type="number"
            inputmode="numeric"
            :min="TICKER_LIMITS.resetIntervalMs.min"
            :max="TICKER_LIMITS.resetIntervalMs.max"
            step="50"
            :value="config.resetIntervalMs"
            @change="updateNumber('resetIntervalMs', $event)"
          />
        </label>
        <label class="ticker-settings__field">
          <span>Minimum overflow <em>px</em></span>
          <input
            type="number"
            inputmode="numeric"
            :min="TICKER_LIMITS.minOverflowPx.min"
            :max="TICKER_LIMITS.minOverflowPx.max"
            step="1"
            :value="config.minOverflowPx"
            @change="updateNumber('minOverflowPx', $event)"
          />
        </label>
        <label class="ticker-settings__field">
          <span>Motion mode</span>
          <select :value="config.mode" @change="updateMode">
            <option value="continuous">Continuous</option>
            <option value="interaction">On interaction</option>
          </select>
        </label>
        <label class="ticker-settings__field">
          <span>Reduced motion</span>
          <select :value="config.reducedMotion" @change="updateReducedMotion">
            <option value="system">Follow system</option>
            <option value="on">On (static)</option>
            <option value="off">Off (always scroll)</option>
          </select>
        </label>
      </div>

      <fieldset class="ticker-settings__categories">
        <legend>Eligible field categories</legend>
        <div v-for="group in groups" :key="group.name" class="ticker-settings__group">
          <span class="ticker-settings__group-name">{{ group.name }}</span>
          <div class="ticker-settings__group-grid">
            <label v-for="category in group.categories" :key="category.id" class="ticker-settings__check">
              <input
                type="checkbox"
                :checked="config.categories[category.id]"
                @change="toggleCategory(category.id, $event)"
              />
              <span>{{ category.label }}</span>
            </label>
          </div>
        </div>
      </fieldset>

      <footer class="ticker-settings__footer">
        <button type="button" @click="resetDefaults">RESET DEFAULTS</button>
        <span>Full values remain available through title and COPY.</span>
      </footer>
    </div>
  </section>
</template>

<style scoped>
.ticker-settings {
  position: fixed;
  top: calc(var(--nai-header-h) + 6px);
  right: var(--nai-space-5);
  z-index: 140;
  display: flex;
  flex-direction: column;
  width: min(430px, calc(100vw - 24px));
  max-height: min(78vh, 720px);
  border: var(--nai-hairline) solid var(--nai-line-strong);
  border-top: 2px solid var(--nai-accent);
  border-radius: 0;
  background: var(--nai-panel);
  box-shadow: var(--nai-shadow);
  color: var(--nai-fg);
}

.ticker-settings__head {
  display: flex;
  align-items: center;
  gap: var(--nai-space-4);
  flex: 0 0 auto;
  padding: var(--nai-space-3) var(--nai-space-4);
  border-bottom: var(--nai-hairline) solid var(--nai-line);
  background: var(--nai-panel-2);
}

.ticker-settings__title {
  color: var(--nai-accent);
  font-size: 9px;
  text-transform: uppercase;
  letter-spacing: 0.8px;
}

.ticker-settings__status {
  font-size: 9px;
  text-transform: uppercase;
  letter-spacing: 0.5px;
}

.ticker-settings__status--running {
  color: var(--nai-ok);
}

.ticker-settings__status--paused {
  color: var(--nai-warn);
}

.ticker-settings__status--off {
  color: var(--nai-dim);
}

.ticker-settings__count {
  color: var(--nai-dim);
  font-size: 9px;
}

.ticker-settings__spacer {
  flex: 1 1 auto;
}

.ticker-settings__body {
  display: flex;
  flex-direction: column;
  gap: var(--nai-space-4);
  min-height: 0;
  overflow-y: auto;
  padding: var(--nai-space-4);
  scrollbar-width: thin;
}

.ticker-settings__row {
  display: flex;
  align-items: center;
  gap: var(--nai-space-4);
}

.ticker-settings__row--primary {
  justify-content: space-between;
}

.ticker-settings__check {
  display: inline-flex;
  align-items: center;
  gap: var(--nai-space-3);
  min-width: 0;
  color: var(--nai-muted);
  font-size: 10px;
  cursor: pointer;
}

.ticker-settings__check input {
  width: 12px;
  height: 12px;
  margin: 0;
  accent-color: var(--nai-accent);
}

.ticker-settings__hint {
  margin: 0;
  color: var(--nai-dim);
  font-size: 9px;
  line-height: 1.45;
}

.ticker-settings__pause {
  height: 22px;
  padding: 0 var(--nai-space-4);
  border: var(--nai-hairline) solid var(--nai-accent);
  border-radius: 0;
  background: transparent;
  color: var(--nai-accent);
  font-size: 9px;
  letter-spacing: 0.6px;
  text-transform: uppercase;
}

.ticker-settings__pause:hover {
  background: var(--nai-hover);
}

.ticker-settings__grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--nai-space-3) var(--nai-space-4);
}

.ticker-settings__field {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  color: var(--nai-dim);
  font-size: 9px;
  text-transform: uppercase;
  letter-spacing: 0.4px;
}

.ticker-settings__field em {
  color: var(--nai-dim);
  font-style: normal;
  letter-spacing: 0;
  text-transform: none;
}

.ticker-settings__field input,
.ticker-settings__field select {
  height: 22px;
  min-width: 0;
  padding: 0 var(--nai-space-3);
  border: var(--nai-hairline) solid var(--nai-line);
  border-radius: 0;
  background: var(--nai-panel-2);
  color: var(--nai-fg);
  font-size: 10px;
  text-transform: none;
  letter-spacing: normal;
}

.ticker-settings__field input:focus,
.ticker-settings__field select:focus {
  border-color: var(--nai-accent);
}

.ticker-settings__categories {
  display: flex;
  flex-direction: column;
  gap: var(--nai-space-3);
  margin: 0;
  padding: var(--nai-space-4);
  border: var(--nai-hairline) solid var(--nai-line);
  background: var(--nai-panel-2);
}

.ticker-settings__categories legend {
  padding: 0 var(--nai-space-3);
  color: var(--nai-accent);
  font-size: 9px;
  text-transform: uppercase;
  letter-spacing: 0.6px;
}

.ticker-settings__group {
  display: flex;
  flex-direction: column;
  gap: var(--nai-space-2);
}

.ticker-settings__group-name {
  color: var(--nai-fg-soft);
  font-size: 9px;
  text-transform: uppercase;
  letter-spacing: 0.5px;
}

.ticker-settings__group-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--nai-space-2) var(--nai-space-4);
}

.ticker-settings__footer {
  display: flex;
  align-items: center;
  gap: var(--nai-space-4);
  flex: 0 0 auto;
  padding-top: var(--nai-space-2);
  border-top: var(--nai-hairline) solid var(--nai-line);
  color: var(--nai-dim);
  font-size: 9px;
}

.ticker-settings__footer button,
.ticker-settings__close {
  height: 20px;
  padding: 0 var(--nai-space-4);
  border: var(--nai-hairline) solid var(--nai-line);
  border-radius: 0;
  background: transparent;
  color: var(--nai-muted);
  font-size: 9px;
  letter-spacing: 0.6px;
  text-transform: uppercase;
}

.ticker-settings__footer button:hover,
.ticker-settings__close:hover {
  border-color: var(--nai-accent);
  color: var(--nai-accent);
  background: var(--nai-hover);
}
</style>
