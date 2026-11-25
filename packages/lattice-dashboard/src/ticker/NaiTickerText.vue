<script setup lang="ts">
/**
 * `NaiTickerText` — the single Vue presentation primitive for overflowing
 * values. It registers DOM nodes with the shared `TickerEngine`; it does not
 * implement its own animation timer.
 *
 * - Fitting text never moves.
 * - Paths reveal root+tail in static fallback (ticker off / reduced motion),
 *   while title/copy/animation always use the exact original value.
 * - Hover, focus, pointer press and text selection pause the shared engine for
 *   that field; hovering also exposes the full value through the native title.
 * - Copy writes the complete original value, never the shortened display.
 */

import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { shortenPath } from './path';
import { tickerEngine, type TickerHandle } from './engine';
import { useTickerState } from './useTickerConfig';
import type { TickerCategoryId } from './config';

const props = withDefaults(
  defineProps<{
    value: string | number | null | undefined;
    kind?: TickerCategoryId;
    /** Convenience alias for `kind="path"` with static root+tail display. */
    path?: boolean;
    /** Offer a COPY control for the complete original value. */
    copy?: boolean;
    /** Optional authorized opener (for example a host-approved directory open). */
    open?: ((value: string) => void) | null;
    placeholder?: string;
  }>(),
  {
    kind: 'generic',
    path: false,
    copy: false,
    open: null,
    placeholder: '—',
  },
);

const host = ref<HTMLSpanElement | null>(null);
const viewport = ref<HTMLSpanElement | null>(null);
const content = ref<HTMLSpanElement | null>(null);
const copyState = ref<'idle' | 'copied' | 'failed'>('idle');
const staticLabel = ref('');
let copyTimer: ReturnType<typeof setTimeout> | null = null;
let handle: TickerHandle | null = null;
let labelResizeObserver: ResizeObserver | null = null;

const { staticFallback } = useTickerState();

const hasValue = computed(() => {
  const value = props.value;
  return value !== null && value !== undefined && String(value).length > 0;
});
const fullText = computed(() => (hasValue.value ? String(props.value) : props.placeholder));
const isPath = computed(() => props.path || props.kind === 'path');
const category = computed<TickerCategoryId>(() => (props.path ? 'path' : props.kind));

/**
 * Picks the widest path abbreviation that still fits the rendered field:
 * first component + 3 tails, then shorter forms, then the drive/UNC root plus
 * the final component. The engine still scrolls the exact full value; this
 * label only serves the reading pause and the ticker-off fallback.
 */
function chooseStaticLabel(value: string, width: number): string {
  const size = host.value === null ? 10 : Number.parseFloat(getComputedStyle(host.value).fontSize);
  const charWidth = Math.max(4, (Number.isFinite(size) ? size : 10) * 0.62);
  const budget = width > 0 ? width / charWidth : 30;
  const candidates = [
    shortenPath(value, { tailSegments: 3, keepAnchor: true }),
    shortenPath(value, { tailSegments: 2, keepAnchor: true }),
    shortenPath(value, { tailSegments: 3, keepAnchor: false }),
    shortenPath(value, { tailSegments: 2, keepAnchor: false }),
    shortenPath(value, { tailSegments: 1, keepAnchor: false }),
  ];
  for (const candidate of candidates) {
    if (candidate.length <= budget) return candidate;
  }
  return candidates[candidates.length - 1] ?? value;
}

function updateStaticLabel(): void {
  if (!isPath.value) {
    staticLabel.value = fullText.value;
    return;
  }
  if (!hasValue.value) {
    staticLabel.value = fullText.value;
    return;
  }
  staticLabel.value = chooseStaticLabel(fullText.value, host.value?.clientWidth ?? 0);
}

const shortText = computed(() =>
  isPath.value
    ? staticLabel.value || shortenPath(fullText.value, { tailSegments: 2, keepAnchor: false })
    : fullText.value,
);
const displayText = computed(() =>
  staticFallback.value && isPath.value ? shortText.value : fullText.value,
);
const showActions = computed(() => hasValue.value && (props.copy || props.open !== null));
const actionTabIndex = computed(() => (showActions.value ? 0 : undefined));

function clearCopyTimer(): void {
  if (copyTimer !== null) {
    clearTimeout(copyTimer);
    copyTimer = null;
  }
}

function announceCopy(state: 'copied' | 'failed'): void {
  copyState.value = state;
  clearCopyTimer();
  copyTimer = setTimeout(() => {
    copyTimer = null;
    copyState.value = 'idle';
  }, 1_400);
}

function fallbackCopy(text: string): boolean {
  try {
    if (typeof document === 'undefined' || typeof document.execCommand !== 'function') return false;
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

async function copyValue(): Promise<void> {
  const text = fullText.value;
  if (!hasValue.value) return;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText !== undefined) {
      await navigator.clipboard.writeText(text);
      announceCopy('copied');
      return;
    }
  } catch {
    // Fall through to the non-async path.
  }
  announceCopy(fallbackCopy(text) ? 'copied' : 'failed');
}

function callOpen(): void {
  if (props.open === null || !hasValue.value) return;
  props.open(fullText.value);
}

function hover(active: boolean): void {
  handle?.setHovered(active);
}

function focus(active: boolean): void {
  handle?.setFocused(active);
}

function press(active: boolean): void {
  if (active) handle?.hold('pointer');
  else handle?.release('pointer');
}

onMounted(() => {
  if (host.value === null || viewport.value === null || content.value === null) return;
  updateStaticLabel();
  handle = tickerEngine.register(
    { host: host.value, viewport: viewport.value, content: content.value },
    { category: category.value },
  );
  if (isPath.value && typeof ResizeObserver !== 'undefined') {
    labelResizeObserver = new ResizeObserver(() => updateStaticLabel());
    labelResizeObserver.observe(host.value);
  }
  const fonts = typeof document === 'undefined' ? undefined : document.fonts;
  if (fonts !== undefined && typeof fonts.ready?.then === 'function') {
    void fonts.ready.then(() => updateStaticLabel());
  }
});

onBeforeUnmount(() => {
  clearCopyTimer();
  labelResizeObserver?.disconnect();
  labelResizeObserver = null;
  handle?.destroy();
  handle = null;
});

watch(
  fullText,
  () => {
    copyState.value = 'idle';
    updateStaticLabel();
    // Live telemetry: re-measure after the DOM text updates, but keep the
    // current reading phase. A value update must not restart the animation.
    void nextTick(() => handle?.refresh());
  },
  { flush: 'post' },
);
watch(
  staticFallback,
  () => {
    void nextTick(() => handle?.invalidate());
  },
  { flush: 'post' },
);
watch(
  isPath,
  () => {
    updateStaticLabel();
    void nextTick(() => handle?.invalidate());
  },
  { flush: 'post' },
);
watch(
  category,
  (next) => {
    void nextTick(() => {
      handle?.setCategory(next);
      handle?.invalidate();
    });
  },
  { flush: 'post' },
);
</script>

<template>
  <span
    ref="host"
    class="nai-ticker"
    :class="{
      'nai-ticker--with-actions': showActions,
      'nai-ticker--path': isPath,
    }"
    :data-ticker-kind="category"
    :data-ticker-static="staticFallback ? 'true' : 'false'"
    :title="fullText"
    :tabindex="actionTabIndex"
    @pointerenter="hover(true)"
    @pointerleave="hover(false); press(false)"
    @focusin="focus(true)"
    @focusout="focus(false)"
    @pointerdown="press(true)"
    @pointerup="press(false)"
    @pointercancel="press(false)"
  >
    <span ref="viewport" class="nai-ticker__viewport">
      <span ref="content" class="nai-ticker__content">{{ displayText }}</span>
    </span>
    <span v-if="isPath && hasValue && !staticFallback" class="nai-ticker__short" aria-hidden="true">{{ shortText }}</span>
    <span v-if="showActions" class="nai-ticker__actions">
      <button
        v-if="copy"
        type="button"
        class="nai-ticker__action"
        :class="`nai-ticker__action--${copyState}`"
        :title="copyState === 'failed' ? 'Clipboard unavailable' : 'Copy the complete original value'"
        aria-label="Copy complete value"
        @click.stop="copyValue"
      >
        {{ copyState === 'copied' ? 'COPIED' : copyState === 'failed' ? 'FAILED' : 'COPY' }}
      </button>
      <button
        v-if="open !== null"
        type="button"
        class="nai-ticker__action"
        title="Open this location with the authorized host opener"
        aria-label="Open location"
        @click.stop="callOpen"
      >
        OPEN
      </button>
    </span>
  </span>
</template>

<style scoped>
.nai-ticker {
  position: relative;
  display: inline-block;
  max-width: 100%;
  min-width: 0;
  vertical-align: bottom;
  line-height: inherit;
  color: inherit;
}

.nai-ticker__viewport {
  display: block;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  white-space: nowrap;
}

.nai-ticker__content {
  display: inline-block;
  white-space: nowrap;
  vertical-align: bottom;
}

/* Paths rest in the recognizable root+tail form during the initial reading
   pause; the full exact value scrolls once revealing starts and stays in the
   title/copy/tooltip. */
.nai-ticker__short {
  display: none;
  position: absolute;
  inset: 0;
  overflow: hidden;
  white-space: nowrap;
}

.nai-ticker[data-ticker-kind="path"][data-ticker-state="waiting"] .nai-ticker__viewport {
  visibility: hidden;
}

.nai-ticker[data-ticker-kind="path"][data-ticker-state="waiting"] .nai-ticker__short {
  display: inline-block;
}

.nai-ticker[data-ticker-overflow="true"] .nai-ticker__short {
  -webkit-mask-image: linear-gradient(90deg, #000 0, #000 calc(100% - 20px), transparent 100%);
  mask-image: linear-gradient(90deg, #000 0, #000 calc(100% - 20px), transparent 100%);
}

/* A subtle edge fade signals that more text exists. No ellipsis is applied
   while the engine scrolls, and layout never reflows. */
.nai-ticker[data-ticker-overflow="true"] .nai-ticker__viewport {
  -webkit-mask-image: linear-gradient(90deg, #000 0, #000 calc(100% - 20px), transparent 100%);
  mask-image: linear-gradient(90deg, #000 0, #000 calc(100% - 20px), transparent 100%);
}

.nai-ticker[data-ticker-state="scrolling"] .nai-ticker__viewport,
.nai-ticker[data-ticker-state="paused"] .nai-ticker__viewport,
.nai-ticker[data-ticker-state="selected"] .nai-ticker__viewport {
  -webkit-mask-image: linear-gradient(
    90deg,
    transparent 0,
    #000 16px,
    #000 calc(100% - 22px),
    transparent 100%
  );
  mask-image: linear-gradient(
    90deg,
    transparent 0,
    #000 16px,
    #000 calc(100% - 22px),
    transparent 100%
  );
}

/* End hold: the final characters are the content; never fade the right edge
   while the tail is aligned with it. Overrides the scrolling/paused mask. */
.nai-ticker[data-ticker-at-end="true"] .nai-ticker__viewport {
  -webkit-mask-image: linear-gradient(90deg, transparent 0, #000 16px, #000 100%);
  mask-image: linear-gradient(90deg, transparent 0, #000 16px, #000 100%);
}

.nai-ticker__actions {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  display: flex;
  align-items: center;
  gap: 2px;
  padding-left: 10px;
  background: linear-gradient(90deg, transparent 0, var(--nai-panel) 28%);
  opacity: 0;
  pointer-events: none;
}

.nai-ticker:hover .nai-ticker__actions,
.nai-ticker:focus-within .nai-ticker__actions {
  opacity: 1;
  pointer-events: auto;
}

.nai-ticker__action {
  height: 16px;
  padding: 0 4px;
  border: var(--nai-hairline) solid var(--nai-line-strong);
  border-radius: 0;
  background: var(--nai-panel-2);
  color: var(--nai-muted);
  font-size: 8px;
  line-height: 14px;
  letter-spacing: 0.4px;
  text-transform: uppercase;
}

.nai-ticker__action:hover {
  border-color: var(--nai-accent);
  color: var(--nai-accent);
  background: var(--nai-hover);
}

.nai-ticker__action--copied {
  border-color: var(--nai-ok);
  color: var(--nai-ok);
}

.nai-ticker__action--failed {
  border-color: var(--nai-bad);
  color: var(--nai-bad);
}

.nai-ticker--path .nai-ticker__content,
.nai-ticker--path .nai-ticker__short {
  color: var(--nai-fg-soft);
}
</style>
