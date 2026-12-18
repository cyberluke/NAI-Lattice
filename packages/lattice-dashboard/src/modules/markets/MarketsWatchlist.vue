<script setup lang="ts">
import { computed, inject, onMounted, ref } from 'vue';
import { APP_CONTEXT_KEY } from '../../app-context';
import type { MarketProviderConfig } from '../../markets/provider';
import { formatCompact, formatDelta, formatPrice } from './provenance';
import ProvenanceBadge from './ProvenanceBadge.vue';

defineProps<{ instanceId?: string }>();

const context = inject(APP_CONTEXT_KEY);
if (context === undefined) throw new Error('markets context is missing');
const markets = context.markets;
if (markets === undefined) throw new Error('markets store is missing');
const store = markets;

const mode = ref<MarketProviderConfig['mode']>(store.providerConfig.value.mode);
const baseUrl = ref(
  store.providerConfig.value.mode === 'http' ? store.providerConfig.value.baseUrl : '',
);
const configMessage = ref<string | null>(null);
const addInput = ref('');
const addError = ref<string | null>(null);

const rows = computed(() =>
  store.watchlist.value.map((symbol) => ({
    symbol,
    quote: store.quotes.value.find((entry) => entry.symbol === symbol) ?? null,
  })),
);
const selectedQuote = store.selectedQuote;

function applyProvider(): void {
  configMessage.value = null;
  if (mode.value === 'signal') {
    const result = store.setProviderConfig({ mode: 'signal' });
    configMessage.value = result.ok ? 'NAI SIGNAL provider applied' : result.error;
    return;
  }
  if (mode.value === 'demo') {
    const result = store.setProviderConfig({ mode: 'demo' });
    configMessage.value = result.ok ? 'demo provider applied' : result.error;
    return;
  }
  const value = baseUrl.value.trim();
  if (value.length === 0) {
    configMessage.value = 'enter an HTTPS base URL or a same-origin /path';
    return;
  }
  const result = store.setProviderConfig({ mode: 'http', baseUrl: value });
  configMessage.value = result.ok ? 'provider applied; refreshing' : result.error;
}

function addSymbol(): void {
  addError.value = null;
  if (store.addSymbol(addInput.value)) {
    addInput.value = '';
    return;
  }
  addError.value = 'invalid symbol or watchlist limit reached';
}

function removeSymbol(event: Event, symbol: string): void {
  event.stopPropagation();
  store.removeSymbol(symbol);
}

onMounted(() => {
  void store.ensureLoaded();
});
</script>

<template>
  <section class="markets-panel">
    <header class="panel-head">
      <div>
        <span class="eyebrow">MARKETS · LINKED CONTEXT</span>
        <h2>Watchlist</h2>
        <p class="subtle">
          Selecting a symbol broadcasts the standard <code>fdc3.instrument</code> context to every
          linked panel.
        </p>
      </div>
      <div class="head-meta">
        <ProvenanceBadge :meta="store.quotesMeta.value" show-detail />
        <span class="count">{{ rows.length }} SYMBOLS</span>
      </div>
    </header>

    <div class="provider-row">
      <label class="field">
        <span>DATA SOURCE</span>
        <select v-model="mode">
          <option value="signal">NAI SIGNAL (LIVE)</option>
          <option value="demo">DEMO (LOCAL)</option>
          <option value="http">HTTP PROVIDER</option>
        </select>
      </label>
      <label v-if="mode === 'http'" class="field field--grow">
        <span>PROVIDER BASE URL</span>
        <input
          v-model="baseUrl"
          type="url"
          spellcheck="false"
          placeholder="https://market-api.example / or /api/markets"
        />
      </label>
      <button class="btn" @click="applyProvider">APPLY</button>
      <span v-if="configMessage" class="config-message">{{ configMessage }}</span>
    </div>
    <p v-if="store.providerError.value" class="alert" role="alert">
      {{ store.providerError.value }}
    </p>

    <div class="add-row">
      <input
        v-model="addInput"
        class="symbol-input mono"
        type="text"
        maxlength="32"
        spellcheck="false"
        placeholder="SEARCH / ADD SYMBOL"
        aria-label="Search for a symbol and add it to the watchlist"
        @keydown.enter="addSymbol"
      />
      <button class="btn" @click="addSymbol">ADD</button>
      <span v-if="addError" class="alert alert--inline" role="alert">{{ addError }}</span>
    </div>

    <div class="table-wrap">
      <table class="quote-table" aria-label="Instrument watchlist">
        <thead>
          <tr>
            <th scope="col">Symbol</th>
            <th scope="col">Last</th>
            <th scope="col">Change</th>
            <th scope="col">Name</th>
            <th scope="col"><span class="visually-hidden">Remove</span></th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="rows.length === 0">
            <td colspan="5" class="empty-row">watchlist is empty</td>
          </tr>
          <tr
            v-for="row in rows"
            :key="row.symbol"
            :class="{ 'row--selected': store.selected.value === row.symbol }"
            @click="store.select(row.symbol)"
          >
            <td class="mono symbol-cell">
              <button
                class="symbol-button"
                :title="`Select ${row.symbol}`"
                @click.stop="store.select(row.symbol)"
              >
                {{ row.symbol }}
              </button>
            </td>
            <td class="mono numbers">
              {{ row.quote ? formatPrice(row.quote.price, row.quote.currency) : '—' }}
            </td>
            <td
              class="mono numbers change-cell"
              :class="{
                'change--up': row.quote !== null && row.quote.change > 0,
                'change--down': row.quote !== null && row.quote.change < 0,
              }"
            >
              {{ row.quote ? formatDelta(row.quote.change, row.quote.changePct) : 'NO QUOTE' }}
            </td>
            <td class="name-cell">{{ row.quote?.name ?? '—' }}</td>
            <td class="remove-cell">
              <button
                class="remove-btn"
                :title="`Remove ${row.symbol}`"
                :aria-label="`Remove ${row.symbol}`"
                @click="removeSymbol($event, row.symbol)"
              >
                ×
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <section v-if="selectedQuote" class="selected-quote" aria-label="Selected instrument detail">
      <div class="selected-head">
        <span class="label">SELECTED</span>
        <strong class="mono">{{ selectedQuote.symbol }}</strong>
        <span class="selected-name">{{ selectedQuote.name }}</span>
      </div>
      <dl class="selected-grid">
        <dt>LAST</dt>
        <dd class="mono">{{ formatPrice(selectedQuote.price, selectedQuote.currency) }}</dd>
        <dt>CHANGE</dt>
        <dd
          class="mono"
          :class="{
            'change--up': selectedQuote.change > 0,
            'change--down': selectedQuote.change < 0,
          }"
        >
          {{ formatDelta(selectedQuote.change, selectedQuote.changePct) }}
        </dd>
        <dt>VOLUME</dt>
        <dd class="mono">{{ formatCompact(selectedQuote.volume) }}</dd>
        <dt>CCY</dt>
        <dd class="mono">{{ selectedQuote.currency }}</dd>
      </dl>
    </section>

    <p v-if="store.lastError.value" class="alert" role="alert">{{ store.lastError.value }}</p>
    <footer class="panel-footer">
      <span>Read-only market data. No trading, brokerage or order submission.</span>
      <span v-if="store.quotesMeta.value" class="mono">
        {{ store.quotesMeta.value.provider }} · {{ store.quotesMeta.value.provenance }}
      </span>
    </footer>
  </section>
</template>

<style scoped>
.markets-panel {
  display: flex;
  flex-direction: column;
  gap: var(--nai-space-3);
  height: 100%;
  min-height: 0;
  padding: var(--nai-space-4);
  overflow-x: hidden;
  overflow-y: auto;
  background: var(--nai-panel);
  container-type: inline-size;
}

.panel-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--nai-space-4);
}

.panel-head h2 {
  margin: var(--nai-space-1) 0 0;
  font-size: 16px;
}

.eyebrow {
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
  letter-spacing: 0.7px;
}

.subtle {
  max-width: 540px;
  margin-top: var(--nai-space-2);
  color: var(--nai-muted);
  font-size: var(--nai-font-size-sm);
}

.head-meta {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: var(--nai-space-2);
  flex: none;
}

.count {
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
}

.provider-row,
.add-row {
  display: flex;
  align-items: flex-end;
  flex-wrap: wrap;
  gap: var(--nai-space-2);
  padding: var(--nai-space-2) 0;
  border-top: 1px solid var(--nai-line);
  border-bottom: 1px solid var(--nai-line);
}

.add-row {
  align-items: center;
}

.field {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 2px;
}

.field span {
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
}

.field--grow {
  flex: 1 1 180px;
  min-width: 0;
}

select,
input {
  height: 24px;
  padding: 0 var(--nai-space-3);
  border: 1px solid var(--nai-line-strong);
  background: var(--nai-panel-2);
  color: var(--nai-fg);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
}

input::placeholder {
  color: var(--nai-dim);
}

.field--grow input {
  width: 100%;
}

.symbol-input {
  width: 130px;
}

.btn {
  height: 24px;
  padding: 0 var(--nai-space-3);
  border: 1px solid var(--nai-line-strong);
  background: var(--nai-panel-2);
  color: var(--nai-fg);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
  letter-spacing: 0.4px;
}

.btn:hover {
  border-color: var(--nai-accent);
  color: var(--nai-accent-strong);
}

.config-message {
  color: var(--nai-muted);
  font-size: var(--nai-font-size-xs);
}

.alert {
  padding: var(--nai-space-2) var(--nai-space-3);
  border-left: 2px solid var(--nai-warn);
  background: var(--nai-warn-bg);
  color: var(--nai-warn);
  font-size: var(--nai-font-size-sm);
}

.alert--inline {
  padding: 2px var(--nai-space-2);
}

.table-wrap {
  min-height: 120px;
  overflow: auto;
  border: 1px solid var(--nai-line);
}

.quote-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--nai-font-size-sm);
}

.quote-table th {
  position: sticky;
  top: 0;
  z-index: 1;
  padding: var(--nai-space-2) var(--nai-space-3);
  border-bottom: 1px solid var(--nai-line-strong);
  background: var(--nai-panel-3);
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
  font-weight: 500;
  letter-spacing: 0.4px;
  text-align: right;
}

.quote-table th:first-child,
.quote-table th:nth-child(4) {
  text-align: left;
}

.quote-table td {
  padding: var(--nai-space-2) var(--nai-space-3);
  border-bottom: 1px solid var(--nai-row-line);
  text-align: right;
}

.quote-table td:first-child,
.quote-table td:nth-child(4) {
  text-align: left;
}

.quote-table tbody tr {
  cursor: pointer;
}

.quote-table tbody tr:hover td {
  background: var(--nai-hover);
}

.row--selected td {
  background: var(--nai-selected) !important;
  box-shadow: inset 2px 0 0 var(--nai-accent);
}

.symbol-cell {
  color: var(--nai-accent-strong);
  font-weight: 600;
  letter-spacing: 0.3px;
}

.symbol-button {
  padding: 0;
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  font-weight: 600;
  letter-spacing: inherit;
  text-align: left;
}

.symbol-button:hover {
  color: var(--nai-accent);
  text-decoration: underline;
}

.change--up {
  color: var(--nai-ok);
}

.change--down {
  color: var(--nai-bad);
}

.name-cell {
  max-width: 220px;
  overflow: hidden;
  color: var(--nai-muted);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.selected-quote {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px 8px;
  border: 1px solid var(--nai-line);
  background: var(--nai-panel-2);
}

.selected-head {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
}

.selected-head .label {
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
  font-size: 8px;
  letter-spacing: 0.5px;
}

.selected-name {
  overflow: hidden;
  color: var(--nai-muted);
  font-size: 10px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.selected-grid {
  display: grid;
  margin: 0;
  gap: 2px 8px;
  grid-template-columns: auto 1fr auto 1fr;
}

.selected-grid dt {
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
  font-size: 8px;
}

.selected-grid dd {
  margin: 0;
  font-size: 11px;
}

.remove-cell {
  width: 28px;
  text-align: center !important;
}

.remove-btn {
  width: 20px;
  height: 20px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--nai-dim);
  font-size: 14px;
  line-height: 1;
}

.remove-btn:hover {
  border-color: var(--nai-bad);
  color: var(--nai-bad);
}

.numbers {
  font-variant-numeric: var(--nai-tabular);
}

.empty-row {
  padding: var(--nai-space-6) !important;
  color: var(--nai-dim);
  text-align: center !important;
}

.panel-footer {
  display: flex;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--nai-space-1) var(--nai-space-4);
  color: var(--nai-dim);
  font-size: var(--nai-font-size-xs);
}

@container (max-width: 520px) {
  .panel-head {
    flex-direction: column;
  }

  .head-meta {
    flex-direction: row;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--nai-space-2);
  }

  .provider-row,
  .add-row {
    align-items: stretch;
  }

  .field--grow {
    flex-basis: 100%;
  }

  .symbol-input {
    flex: 1 1 auto;
    width: auto;
  }

  .quote-table th:nth-child(4),
  .quote-table td:nth-child(4) {
    display: none;
  }

  .panel-footer {
    flex-direction: column;
  }
}

@container (max-width: 360px) {
  .subtle {
    display: none;
  }

  .panel-head h2 {
    font-size: 14px;
  }

  .quote-table th,
  .quote-table td {
    padding-right: 4px;
    padding-left: 4px;
  }

  .quote-table {
    font-size: 10.5px;
  }
}

.visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}
</style>
