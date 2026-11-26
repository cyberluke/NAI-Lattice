<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { APP_CONTEXT_KEY, TIME_CONTEXT_KEY } from '../app-context';
import { parseGlobalQuery } from '../search/query';
import {
  TIME_PRESETS,
  createTimeContextStore,
  fromLocalDateTimeInput,
  toLocalDateTimeInput,
  type TimePreset,
} from '../time/context';
import { formatCount } from '../ui/format';

const context = inject(APP_CONTEXT_KEY);
if (context === undefined) throw new Error('global search context is missing');
const investigation = context.investigation;
// Fallback keeps the toolbar mountable in isolation; the app provides the
// interop-backed store (the single source of truth).
const time = inject(TIME_CONTEXT_KEY, null) ?? createTimeContextStore({ storage: null });

const HISTORY_KEY = 'nai.lattice.query.history.v1';
const history = ref<string[]>(loadHistory());
const query = ref('');
const validationError = ref<string | null>(null);
const searchInput = ref<HTMLInputElement | null>(null);
const customOpen = ref(false);
const customSince = ref('');
const customUntil = ref('');
const customError = ref<string | null>(null);
const customSinceInput = ref<HTMLInputElement | null>(null);

const status = computed(() => investigation.searchStatus.value);
const statusText = computed(() => {
  switch (status.value.state) {
    case 'running':
      return 'SEARCHING';
    case 'error':
      return 'QUERY FAILED';
    case 'done':
      if (status.value.count === 0) return 'NO MATCHES';
      return `${formatCount(status.value.count)} ROWS${status.value.truncated ? ' · PARTIAL' : ''}${
        status.value.message === null ? '' : ` · ${status.value.message}`
      }`;
    default:
      return '';
  }
});
const statusTone = computed(() => {
  if (status.value.state === 'error') return 'bad';
  if (status.value.truncated) return 'warn';
  return 'muted';
});
const suggestions = computed(() => {
  const fields = [
    'component:',
    'trace:',
    'level:error',
    'level:warn',
    'level:info',
    'level:debug',
    'level:trace',
  ];
  return Array.from(new Set([...history.value, ...fields])).slice(0, 16);
});

function loadHistory(): string[] {
  try {
    const raw = window.localStorage.getItem(HISTORY_KEY);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string').slice(0, 10) : [];
  } catch {
    return [];
  }
}

function remember(value: string): void {
  const trimmed = value.trim();
  if (trimmed.length === 0) return;
  history.value = [trimmed, ...history.value.filter((entry) => entry !== trimmed)].slice(0, 10);
  try {
    window.localStorage.setItem(HISTORY_KEY, JSON.stringify(history.value));
  } catch {
    // History is a convenience; a storage failure must not block the query.
  }
}

function submit(): void {
  const parsed = parseGlobalQuery(query.value);
  if (parsed.error !== null) {
    validationError.value = parsed.error;
    return;
  }
  validationError.value = null;
  investigation.requestSearch({
    text: parsed.text,
    component: parsed.component,
    trace: parsed.trace,
    level: parsed.level,
    sinceMs: time.sinceMs.value ?? investigation.sinceMs.value,
    untilMs: time.untilMs.value,
  });
  remember(query.value);
}

function resetQuery(): void {
  query.value = '';
  validationError.value = null;
}

function isTimeActive(preset: TimePreset): boolean {
  if (preset === 'custom') return customOpen.value || time.preset.value === 'custom';
  return !customOpen.value && time.preset.value === preset;
}

function selectTime(preset: TimePreset): void {
  customError.value = null;
  if (preset === 'custom') {
    openCustom();
    return;
  }
  customOpen.value = false;
  time.selectPreset(preset);
}

function openCustom(): void {
  const now = Date.now();
  const start = time.sinceMs.value ?? now - 15 * 60 * 1000;
  const end = time.untilMs.value ?? now;
  customSince.value = toLocalDateTimeInput(start);
  customUntil.value = toLocalDateTimeInput(end);
  customError.value = null;
  customOpen.value = true;
  void nextTick(() => customSinceInput.value?.focus());
}

function applyCustom(): void {
  const start = fromLocalDateTimeInput(customSince.value);
  const end = fromLocalDateTimeInput(customUntil.value);
  if (start === null || end === null) {
    customError.value = 'Enter both a start and an end.';
    return;
  }
  if (!time.setRange(start, end)) {
    customError.value = 'End must follow start.';
    return;
  }
  customOpen.value = false;
  customError.value = null;
}

function cancelCustom(): void {
  customOpen.value = false;
  customError.value = null;
}

function returnLive(): void {
  customOpen.value = false;
  customError.value = null;
  time.clear();
}

function shiftWindow(direction: -1 | 1): void {
  const start = time.sinceMs.value;
  const end = time.untilMs.value;
  if (start === null || end === null) return;
  const span = end - start;
  if (!time.setRange(start + direction * span, end + direction * span)) return;
  customOpen.value = false;
}

function focusSearch(): void {
  searchInput.value?.focus();
  searchInput.value?.select();
}

function onWindowKeydown(event: KeyboardEvent): void {
  const target = event.target instanceof HTMLElement ? event.target : null;
  const editable = target?.closest('input, textarea, select, [contenteditable="true"]') ?? null;
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    focusSearch();
    return;
  }
  if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && editable === null) {
    event.preventDefault();
    focusSearch();
  }
}

onMounted(() => window.addEventListener('keydown', onWindowKeydown));
onBeforeUnmount(() => window.removeEventListener('keydown', onWindowKeydown));
</script>

<template>
  <section class="global-toolbar" aria-label="Global query and time context">
    <div class="global-toolbar__row">
      <form class="global-query" role="search" @submit.prevent="submit">
        <label class="global-query__label" for="global-query-input">QUERY</label>
        <input
          id="global-query-input"
          ref="searchInput"
          v-model="query"
          class="global-query__input"
          type="search"
          autocomplete="off"
          spellcheck="false"
          list="global-query-suggestions"
          placeholder='component:"nai-os" AND level:ERROR'
          :aria-invalid="validationError !== null"
          aria-describedby="global-query-status"
          @input="validationError = null"
          @keydown.esc="resetQuery"
        />
        <datalist id="global-query-suggestions">
          <option v-for="suggestion in suggestions" :key="suggestion" :value="suggestion" />
        </datalist>
        <button type="submit" class="global-query__submit">SEARCH</button>
        <button v-if="query.length > 0" type="button" class="global-query__reset" @click="resetQuery">
          RESET QUERY
        </button>
        <span
          id="global-query-status"
          class="global-query__status"
          :class="`tone--${statusTone}`"
          role="status"
          aria-live="polite"
          :title="status.message ?? undefined"
        >
          {{ validationError ?? statusText }}
        </span>
      </form>
      <kbd class="global-toolbar__hint" title="Press / or Ctrl+K to focus the global query">/</kbd>
    </div>
    <div class="time-bar" role="group" aria-label="Global time range">
      <span class="time-bar__label">TIME</span>
      <div class="time-presets">
        <button
          v-for="preset in TIME_PRESETS"
          :key="preset.id"
          type="button"
          class="time-preset"
          :class="{ 'is-active': isTimeActive(preset.id) }"
          :aria-pressed="isTimeActive(preset.id)"
          :data-time-preset="preset.id"
          :title="
            preset.id === 'custom'
              ? 'Absolute start and end'
              : preset.id === 'live'
                ? 'Rolling live window'
                : `Last ${preset.label}`
          "
          @click="selectTime(preset.id)"
        >
          {{ preset.label }}
        </button>
      </div>
      <button
        type="button"
        class="time-shift"
        title="Previous window"
        :disabled="time.isLive.value"
        @click="shiftWindow(-1)"
      >
        ‹
      </button>
      <button
        type="button"
        class="time-shift"
        title="Next window"
        :disabled="time.isLive.value"
        @click="shiftWindow(1)"
      >
        ›
      </button>
      <span class="time-active" role="status" aria-live="polite" :title="time.label.value">
        WINDOW {{ time.label.value }}
      </span>
      <button v-if="!time.isLive.value" type="button" class="time-return-live" @click="returnLive">
        RETURN LIVE
      </button>
      <form
        v-if="customOpen"
        class="time-custom"
        @submit.prevent="applyCustom"
        @keydown.esc="cancelCustom"
      >
        <label class="time-custom__field">
          FROM
          <input
            ref="customSinceInput"
            v-model="customSince"
            type="datetime-local"
            step="1"
            aria-label="Time range start"
          />
        </label>
        <label class="time-custom__field">
          TO
          <input
            v-model="customUntil"
            type="datetime-local"
            step="1"
            aria-label="Time range end"
          />
        </label>
        <button type="submit" class="time-custom__apply">APPLY</button>
        <button type="button" class="time-custom__cancel" @click="cancelCustom">CANCEL</button>
        <span v-if="customError" class="time-custom__error" role="alert">{{ customError }}</span>
      </form>
    </div>
  </section>
</template>

<style scoped>
.global-toolbar {
  display: flex;
  flex: 0 0 auto;
  flex-direction: column;
  border-bottom: var(--nai-hairline) solid var(--nai-line);
  background: var(--nai-panel);
}

.global-toolbar__row {
  display: flex;
  align-items: center;
  gap: var(--nai-space-4);
  height: var(--nai-toolbar-h);
  padding: 0 var(--nai-space-5);
}

.global-query {
  display: flex;
  flex: 1 1 auto;
  min-width: 0;
  align-items: center;
  gap: var(--nai-space-3);
}

.global-query__label {
  flex: 0 0 auto;
  color: var(--nai-muted);
  font-size: 9px;
  letter-spacing: 0.6px;
  text-transform: uppercase;
}

.global-query__input {
  flex: 1 1 auto;
  min-width: 80px;
  height: 22px;
  padding: 0 var(--nai-space-4);
  border: var(--nai-hairline) solid var(--nai-line-strong);
  border-radius: 0;
  background: var(--nai-panel-2);
  color: var(--nai-fg);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-sm);
  outline: none;
}

.global-query__input::placeholder {
  color: var(--nai-muted);
  opacity: 1;
}

.global-query__input:focus-visible {
  border-color: var(--nai-focus);
  box-shadow: inset 0 0 0 1px var(--nai-focus);
}

.global-query__submit,
.global-query__reset {
  flex: 0 0 auto;
  height: 22px;
  padding: 0 var(--nai-space-4);
  border: var(--nai-hairline) solid var(--nai-line-strong);
  border-radius: 0;
  background: transparent;
  color: var(--nai-muted);
  font-size: 9px;
  letter-spacing: 0.6px;
  text-transform: uppercase;
}

.global-query__submit {
  color: var(--nai-accent);
  border-color: var(--nai-accent);
}

.global-query__submit:hover,
.global-query__reset:hover {
  background: var(--nai-hover);
}

.global-query__status {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 260px;
  overflow: hidden;
  color: var(--nai-muted);
  font-size: 9px;
  letter-spacing: 0.4px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.global-query__status.tone--bad {
  color: var(--nai-bad);
}

.global-query__status.tone--warn {
  color: var(--nai-warn);
}

.global-toolbar__hint {
  flex: 0 0 auto;
  padding: 1px var(--nai-space-3);
  border: var(--nai-hairline) solid var(--nai-line-strong);
  color: var(--nai-muted);
  font-family: var(--nai-font-mono);
  font-size: 9px;
}

.time-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--nai-space-2) var(--nai-space-3);
  min-height: 28px;
  padding: 0 var(--nai-space-5) var(--nai-space-3);
  border-top: var(--nai-hairline) solid var(--nai-line);
  background: var(--nai-panel);
}

.time-bar__label {
  flex: 0 0 auto;
  color: var(--nai-muted);
  font-size: 9px;
  letter-spacing: 0.6px;
  text-transform: uppercase;
}

.time-presets {
  display: flex;
  flex-wrap: wrap;
  gap: 2px;
}

.time-preset,
.time-shift,
.time-return-live,
.time-custom__apply,
.time-custom__cancel {
  height: 20px;
  padding: 0 6px;
  border: var(--nai-hairline) solid var(--nai-line-strong);
  border-radius: 0;
  background: transparent;
  color: var(--nai-muted);
  font-size: 9px;
  letter-spacing: 0.4px;
  text-transform: uppercase;
}

.time-preset:hover,
.time-shift:hover:not(:disabled),
.time-return-live:hover,
.time-custom__apply:hover,
.time-custom__cancel:hover {
  background: var(--nai-hover);
}

.time-preset.is-active {
  border-color: var(--nai-accent);
  background: var(--nai-panel-2);
  color: var(--nai-accent);
}

.time-shift {
  width: 20px;
  padding: 0;
  font-size: 12px;
  line-height: 1;
}

.time-shift:disabled {
  opacity: 0.4;
  cursor: default;
}

.time-active {
  min-width: 0;
  max-width: 460px;
  overflow: hidden;
  color: var(--nai-dim);
  font-size: 9px;
  letter-spacing: 0.4px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.time-return-live,
.time-custom__apply {
  border-color: var(--nai-accent);
  color: var(--nai-accent);
}

.time-custom {
  display: flex;
  flex-basis: 100%;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--nai-space-2) var(--nai-space-3);
  color: var(--nai-muted);
  font-size: 9px;
  letter-spacing: 0.4px;
}

.time-custom__field {
  display: flex;
  align-items: center;
  gap: var(--nai-space-2);
}

.time-custom__field input {
  height: 20px;
  padding: 0 4px;
  border: var(--nai-hairline) solid var(--nai-line-strong);
  border-radius: 0;
  background: var(--nai-panel-2);
  color: var(--nai-fg);
  color-scheme: dark;
  font-size: 10px;
}

.time-custom__field input:focus-visible {
  border-color: var(--nai-focus);
  outline: none;
}

.time-custom__error {
  color: var(--nai-bad);
  font-size: 9px;
  letter-spacing: 0.3px;
}

@media (max-width: 1200px) {
  .global-query__label,
  .global-toolbar__hint,
  .time-bar__label {
    display: none;
  }

  .global-query__status,
  .time-active {
    max-width: 220px;
  }
}
</style>
