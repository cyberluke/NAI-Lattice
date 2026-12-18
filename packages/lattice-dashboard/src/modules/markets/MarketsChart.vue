<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { APP_CONTEXT_KEY } from '../../app-context';
import { CHART_COLORS, CHART_TEXT_STYLE, type LatticeChartOption } from '../../charts/echarts';
import { FDC3_CONTEXTS } from '../../extensions/contracts';
import type { MarketCandle, MarketDataMeta, MarketRange } from '../../markets/provider';
import EChart from '../../ui/EChart.vue';
import ProvenanceBadge from './ProvenanceBadge.vue';
import { formatPrice } from './provenance';

defineProps<{ instanceId?: string }>();

const RANGES: MarketRange[] = ['1M', '3M', '6M', '1Y'];

const context = inject(APP_CONTEXT_KEY);
if (context === undefined) throw new Error('markets context is missing');
const markets = context.markets;
if (markets === undefined) throw new Error('markets store is missing');
const store = markets;

const range = ref<MarketRange>('1Y');
const candles = ref<MarketCandle[]>([]);
const meta = ref<MarketDataMeta | null>(null);
const loading = ref(false);
const error = ref<string | null>(null);
let requestToken = 0;

const symbol = store.selected;
const name = store.selectedName;
const selectedQuote = store.selectedQuote;
const lastCandle = computed(() => candles.value.at(-1) ?? null);
const lastPrice = computed(() => selectedQuote.value?.price ?? lastCandle.value?.c ?? null);
const change = computed(() => selectedQuote.value?.change ?? null);
const changePct = computed(() => selectedQuote.value?.changePct ?? null);

async function load(): Promise<void> {
  const currentSymbol = store.selected.value;
  if (currentSymbol.length === 0) {
    candles.value = [];
    meta.value = null;
    error.value = 'select an instrument';
    return;
  }
  const token = ++requestToken;
  loading.value = true;
  error.value = null;
  try {
    const result = await store.provider.value.candles(currentSymbol, range.value);
    if (token !== requestToken) return;
    candles.value = result.candles;
    meta.value = result.meta;
    if (result.meta.provenance === 'unavailable') {
      error.value = result.meta.detail ?? 'candles are unavailable';
    }
  } catch (caught) {
    if (token !== requestToken) return;
    candles.value = [];
    meta.value = null;
    error.value = caught instanceof Error ? caught.message : 'candle request failed';
  } finally {
    if (token === requestToken) loading.value = false;
  }
}

const option = computed<LatticeChartOption>(() => {
  const dates = candles.value.map((candle) => {
    try {
      return new Date(candle.t).toISOString().slice(0, 10);
    } catch {
      return String(candle.t);
    }
  });
  return {
    animation: false,
    backgroundColor: 'transparent',
    grid: [
      { left: 8, right: 14, top: 10, bottom: 80, containLabel: true },
      { left: 8, right: 14, height: 32, bottom: 38, containLabel: false },
    ],
    dataZoom: [
      {
        type: 'inside',
        xAxisIndex: [0, 1],
        filterMode: 'none',
        zoomOnMouseWheel: true,
        moveOnMouseMove: true,
        moveOnMouseWheel: false,
      },
      {
        type: 'slider',
        xAxisIndex: [0, 1],
        height: 10,
        bottom: 0,
        borderColor: 'transparent',
        backgroundColor: 'rgba(255,255,255,0.04)',
        fillerColor: 'rgba(80,209,186,0.20)',
        handleStyle: { color: '#50D1BA' },
        showDetail: false,
        brushSelect: true,
      },
    ],
    tooltip: {
      trigger: 'axis',
      backgroundColor: 'rgba(10, 13, 18, 0.94)',
      borderColor: CHART_COLORS.grid,
      textStyle: { ...CHART_TEXT_STYLE, color: CHART_COLORS.fg },
      axisPointer: { link: [{ xAxisIndex: 'all' }] },
    },
    xAxis: [
      {
        type: 'category',
        gridIndex: 0,
        data: dates,
        axisLine: { lineStyle: { color: CHART_COLORS.grid } },
        axisTick: { show: false },
        axisLabel: { show: false },
      },
      {
        type: 'category',
        gridIndex: 1,
        data: dates,
        axisLine: { lineStyle: { color: CHART_COLORS.grid } },
        axisTick: { show: false },
        axisLabel: { ...CHART_TEXT_STYLE, hideOverlap: true },
      },
    ],
    yAxis: [
      {
        type: 'value',
        gridIndex: 0,
        scale: true,
        splitLine: { lineStyle: { color: CHART_COLORS.grid } },
        axisLine: { show: false },
        axisLabel: { ...CHART_TEXT_STYLE },
      },
      {
        type: 'value',
        gridIndex: 1,
        scale: true,
        splitLine: { show: false },
        axisLine: { show: false },
        axisLabel: { show: false },
      },
    ],
    series: [
      {
        type: 'candlestick',
        name: store.selected.value,
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: candles.value.map((candle) => [candle.o, candle.c, candle.l, candle.h]),
        itemStyle: {
          color: CHART_COLORS.ok,
          color0: CHART_COLORS.bad,
          borderColor: CHART_COLORS.ok,
          borderColor0: CHART_COLORS.bad,
        },
        barMaxWidth: 10,
      },
      {
        type: 'bar',
        name: 'Volume',
        xAxisIndex: 1,
        yAxisIndex: 1,
        data: candles.value.map((candle) => ({
          value: candle.v,
          itemStyle: {
            color: candle.c >= candle.o ? `${CHART_COLORS.ok}8f` : `${CHART_COLORS.bad}8f`,
          },
        })),
        barMaxWidth: 8,
      },
    ],
  };
});

function setRange(value: MarketRange): void {
  if (range.value === value) return;
  range.value = value;
}

onMounted(() => {
  const current = context.interopHub.getCurrentContext(FDC3_CONTEXTS.instrument);
  if (current !== null) {
    const metadata = context.interopHub.getCurrentContextWithMetadata(FDC3_CONTEXTS.instrument);
    store.selectFromContext(current, metadata?.metadata ?? null);
  }
  void load();
});

watch([store.selected, range], () => {
  void load();
});

onBeforeUnmount(() => {
  requestToken += 1;
});
</script>

<template>
  <section class="chart-panel">
    <header class="panel-head">
      <div class="instrument">
        <span class="eyebrow">INSTRUMENT CHART</span>
        <h2>{{ symbol || 'No instrument' }}<span v-if="name" class="instrument-name">{{ name }}</span></h2>
        <div class="price-line">
          <span class="price mono">{{ lastPrice === null ? '—' : formatPrice(lastPrice) }}</span>
          <span
            v-if="change !== null && changePct !== null"
            class="price-change mono"
            :class="change >= 0 ? 'price-change--up' : 'price-change--down'"
          >
            {{ change >= 0 ? '+' : '' }}{{ change.toFixed(2) }} ({{ changePct.toFixed(2) }}%)
          </span>
          <ProvenanceBadge :meta="meta" show-detail />
        </div>
      </div>
      <div class="range-row" role="group" aria-label="Chart range">
        <button
          v-for="entry in RANGES"
          :key="entry"
          class="range-btn"
          :class="{ 'range-btn--active': range === entry }"
          @click="setRange(entry)"
        >
          {{ entry }}
        </button>
      </div>
    </header>

    <div class="chart-body">
      <EChart
        v-if="candles.length > 0 && error === null"
        :option="option"
        :aria-label="`${symbol} candlestick chart, ${range}`"
      />
      <div v-else class="state" :class="{ 'state--error': error !== null }" role="status">
        <span class="eyebrow">{{ loading ? 'LOADING' : error !== null ? 'UNAVAILABLE' : 'NO DATA' }}</span>
        <p>{{ loading ? 'requesting candles…' : error ?? 'no candles returned for this instrument' }}</p>
      </div>
    </div>

    <footer class="chart-footer">
      <span>Wheel to zoom · drag to pan · daily candles · read-only</span>
      <span class="mono">{{ store.provider.value.id }} · {{ meta?.provenance ?? 'no data' }}</span>
    </footer>
  </section>
</template>

<style scoped>
.chart-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-width: 0;
  min-height: 0;
  padding: var(--nai-space-4);
  overflow: hidden;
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
  flex-wrap: wrap;
}

.instrument {
  min-width: 0;
  flex: 1 1 260px;
}

.eyebrow {
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
  letter-spacing: 0.7px;
}

.instrument h2 {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: var(--nai-space-1) var(--nai-space-3);
  margin: var(--nai-space-1) 0 0;
  font-size: 16px;
  font-family: var(--nai-font-mono);
  overflow-wrap: anywhere;
}

.instrument-name {
  color: var(--nai-muted);
  font-family: var(--nai-font-ui);
  font-size: var(--nai-font-size-sm);
  font-weight: 400;
}

.price-line {
  display: flex;
  align-items: center;
  gap: var(--nai-space-3);
  margin-top: var(--nai-space-2);
}

.price {
  color: var(--nai-fg);
  font-size: 15px;
  font-variant-numeric: var(--nai-tabular);
}

.price-change {
  font-size: var(--nai-font-size-xs);
  font-variant-numeric: var(--nai-tabular);
}

.price-change--up {
  color: var(--nai-ok);
}

.price-change--down {
  color: var(--nai-bad);
}

.range-row {
  display: flex;
  gap: 2px;
  flex: none;
  flex-wrap: wrap;
}

.range-btn {
  padding: 2px var(--nai-space-3);
  border: 1px solid var(--nai-line);
  background: transparent;
  color: var(--nai-muted);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
}

.range-btn--active {
  border-color: var(--nai-accent);
  background: var(--nai-selected);
  color: var(--nai-accent-strong);
}

.chart-body {
  position: relative;
  flex: 1 1 0;
  min-width: 0;
  min-height: 0;
  margin-top: var(--nai-space-2);
  overflow: hidden;
}

.state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--nai-space-2);
  height: 100%;
  color: var(--nai-dim);
  font-size: var(--nai-font-size-sm);
  text-align: center;
}

.state--error {
  color: var(--nai-bad);
}

.chart-footer {
  display: flex;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--nai-space-1) var(--nai-space-4);
  padding-top: var(--nai-space-2);
  border-top: 1px solid var(--nai-line);
  color: var(--nai-dim);
  font-size: var(--nai-font-size-xs);
}

@container (max-width: 520px) {
  .panel-head {
    flex-direction: column;
  }

  .range-row {
    width: 100%;
  }

  .range-btn {
    flex: 1 1 auto;
  }

  .chart-footer {
    flex-direction: column;
  }
}

.mono {
  font-family: var(--nai-font-mono);
}
</style>
