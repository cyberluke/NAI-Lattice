<script setup lang="ts">
import { computed } from 'vue';
import type { MarketDataMeta } from '../../markets/provider';
import { formatAsOf, provenanceClass, provenanceLabel } from './provenance';

const props = defineProps<{
  meta: MarketDataMeta | null | undefined;
  /** Show provider and as-of time next to the badge. */
  showDetail?: boolean;
}>();

const label = computed(() => provenanceLabel(props.meta));
const className = computed(() => provenanceClass(props.meta));
const detail = computed(() => {
  const meta = props.meta;
  if (meta === null || meta === undefined) return '';
  const parts = [meta.provider, formatAsOf(meta.asOfMs)];
  if (meta.detail !== null && meta.detail.length > 0) parts.push(meta.detail);
  return parts.join(' · ');
});
</script>

<template>
  <span class="prov-wrap" :title="detail || label">
    <span :class="className">{{ label }}</span>
    <span v-if="showDetail && meta" class="prov-detail">{{ detail }}</span>
  </span>
</template>

<style scoped>
.prov-wrap {
  display: inline-flex;
  align-items: center;
  gap: var(--nai-space-3);
  min-width: 0;
}

.prov-badge {
  display: inline-flex;
  align-items: center;
  height: 18px;
  padding: 0 var(--nai-space-3);
  border: 1px solid var(--nai-line-strong);
  border-radius: var(--nai-radius);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
  letter-spacing: 0.5px;
  white-space: nowrap;
}

.prov--live {
  color: var(--nai-ok);
  border-color: var(--nai-ok);
  background: var(--nai-accent-bg);
}

.prov--delayed {
  color: var(--nai-warn);
  border-color: var(--nai-warn);
  background: var(--nai-warn-bg);
}

.prov--cached {
  color: var(--nai-fg-soft);
  border-color: var(--nai-line-strong);
  background: var(--nai-panel-3);
}

.prov--demo {
  color: var(--nai-accent);
  border-color: var(--nai-accent);
  background: var(--nai-accent-bg);
}

.prov--unavailable {
  color: var(--nai-bad);
  border-color: var(--nai-bad);
  background: var(--nai-warn-bg);
}

.prov-detail {
  min-width: 0;
  overflow: hidden;
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
