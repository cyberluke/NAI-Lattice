/**
 * Vue bindings for the framework-independent ticker engine.
 *
 * Only configuration/pause/visibility changes touch Vue state; the per-frame
 * transform updates stay inside the engine and never trigger a render.
 */

import { computed, shallowRef, type ComputedRef, type ShallowRef } from 'vue';
import {
  reducedMotionActive,
  systemPrefersReducedMotion,
  type TickerConfig,
} from './config';
import { tickerEngine, type TickerRuntimeState } from './engine';

const configRef: ShallowRef<TickerConfig> = shallowRef(tickerEngine.getConfig());
const runtimeRef: ShallowRef<TickerRuntimeState> = shallowRef({
  paused: tickerEngine.isGlobalPaused(),
  running: false,
  entries: 0,
});
const systemReducedRef: ShallowRef<boolean> = shallowRef(systemPrefersReducedMotion());

tickerEngine.subscribe((config) => {
  configRef.value = config;
});
tickerEngine.subscribeRuntime((runtime) => {
  runtimeRef.value = runtime;
});

if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
  try {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = (): void => {
      systemReducedRef.value = query.matches;
    };
    if (typeof query.addEventListener === 'function') {
      query.addEventListener('change', update);
    } else if (typeof query.addListener === 'function') {
      query.addListener(update);
    }
  } catch {
    // A blocked media query keeps the conservative (motion-enabled) default.
  }
}

export interface TickerVueState {
  readonly config: ShallowRef<TickerConfig>;
  readonly reducedMotion: ComputedRef<boolean>;
  /** True when path values should use the static root+tail abbreviation. */
  readonly staticFallback: ComputedRef<boolean>;
}

export function useTickerState(): TickerVueState {
  return {
    config: configRef,
    reducedMotion: computed(() => reducedMotionActive(configRef.value, systemReducedRef.value)),
    staticFallback: computed(
      () => !configRef.value.enabled || reducedMotionActive(configRef.value, systemReducedRef.value),
    ),
  };
}

export function useTickerRuntime(): ShallowRef<TickerRuntimeState> {
  return runtimeRef;
}

export function useTickerConfig(): ShallowRef<TickerConfig> {
  return configRef;
}
