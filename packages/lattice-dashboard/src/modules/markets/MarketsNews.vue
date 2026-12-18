<script setup lang="ts">
import { inject, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { APP_CONTEXT_KEY } from '../../app-context';
import { FDC3_CONTEXTS } from '../../extensions/contracts';
import type { MarketDataMeta } from '../../markets/provider';
import type { SignalLanguage, SignalSearchSummary } from '../../signal/client';
import { formatAsOf } from './provenance';
import ProvenanceBadge from './ProvenanceBadge.vue';

defineProps<{ instanceId?: string }>();

const context = inject(APP_CONTEXT_KEY);
if (context === undefined) throw new Error('markets context is missing');
const markets = context.markets;
if (markets === undefined) throw new Error('markets store is missing');
const store = markets;
const signal = context.signal;

interface NewsRow {
  id: string;
  title: string;
  originalTitle: string;
  summary: string | null;
  originalSummary: string | null;
  source: string;
  url: string | null;
  publishedAtMs: number | null;
  translated: boolean;
  showOriginal: boolean;
}

const rows = ref<NewsRow[]>([]);
const meta = ref<MarketDataMeta | null>(null);
const loading = ref(false);
const error = ref<string | null>(null);
const language = ref<SignalLanguage>('en');
let requestToken = 0;
const cancelKey = 'markets-news';

const symbol = store.selected;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown, max = 2_000): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function cleanSummary(raw: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (
    /^we use cookies and data/i.test(trimmed) ||
    /^before you continue to/i.test(trimmed) ||
    /^this website uses cookies/i.test(trimmed) ||
    /^by clicking accept/i.test(trimmed) ||
    /^please enable cookies/i.test(trimmed) ||
    /^accept all cookies/i.test(trimmed)
  ) {
    return null;
  }
  return trimmed.length > 0 ? trimmed : null;
}

function readNews(summary: SignalSearchSummary): NewsRow[] {
  const module = summary.modules['news'];
  const raw = Array.isArray(module)
    ? module
    : isRecord(module) && Array.isArray(module['items'])
      ? module['items']
      : [];
  const translations = summary.translations['news'] ?? {};
  const out: NewsRow[] = [];
  const seen = new Set<string>();
  for (const item of raw.slice(0, 30)) {
    if (!isRecord(item)) continue;
    const url = text(item['url'], 2_048);
    const originalTitle = text(item['title'], 500);
    if (originalTitle.length === 0) continue;
    const id = url.length > 0 ? url : originalTitle;
    if (seen.has(id)) continue;
    seen.add(id);
    const translation = url.length > 0 ? translations[url] : undefined;
    const translatedTitle = text(translation?.title, 500);
    const translatedSummary = cleanSummary(text(translation?.content, 2_000));
    const originalSummary = cleanSummary(text(item['summary'], 2_000));
    const published = text(item['published'], 80);
    const parsed = published.length > 0 ? Date.parse(published) : Number.NaN;
    out.push({
      id,
      title: translatedTitle.length > 0 ? translatedTitle : originalTitle,
      originalTitle,
      summary: translatedSummary ?? originalSummary,
      originalSummary,
      source: text(item['source'], 200) || 'NAI SIGNAL',
      url: url.length > 0 ? url : null,
      publishedAtMs: Number.isFinite(parsed) ? parsed : null,
      translated: translatedTitle.length > 0 || (translatedSummary !== null && translatedSummary.length > 0),
      showOriginal: false,
    });
  }
  return out;
}

function unavailableMeta(detail: string): MarketDataMeta {
  return {
    provenance: 'unavailable',
    provider: 'NAI SIGNAL',
    asOfMs: Date.now(),
    detail,
  };
}

async function load(): Promise<void> {
  const current = store.selected.value;
  if (current.length === 0) {
    rows.value = [];
    meta.value = null;
    error.value = 'select an instrument';
    return;
  }
  const token = ++requestToken;
  loading.value = true;
  error.value = null;
  try {
    const query = [current, store.selectedName.value ?? ''].filter((part) => part.trim().length > 0).join(' ');
    const summary = await signal.search(query, {
      language: language.value,
      key: cancelKey,
      maxEvents: 320,
      investigationId: `markets:${current}`,
    });
    if (token !== requestToken || summary.cancelled) return;
    if (!summary.ok) {
      rows.value = [];
      meta.value = unavailableMeta(summary.error ?? 'NAI SIGNAL Newswire is unavailable');
      error.value = summary.error ?? 'NAI SIGNAL Newswire is unavailable';
      return;
    }
    rows.value = readNews(summary);
    meta.value = {
      provenance: summary.meta.stale ? 'cached' : 'live',
      provider: 'NAI SIGNAL',
      asOfMs: summary.meta.remoteGeneratedAtUnixMs ?? summary.meta.fetchedAtUnixMs ?? Date.now(),
      detail: summary.meta.error ?? (summary.meta.stale ? 'served from the verified host cache' : null),
    };
    if (rows.value.length === 0) {
      error.value = 'NAI SIGNAL returned no news items for this instrument';
    }
  } catch (caught) {
    if (token !== requestToken) return;
    const detail = caught instanceof Error ? caught.message : 'NAI SIGNAL request failed';
    rows.value = [];
    meta.value = unavailableMeta(detail);
    error.value = detail;
  } finally {
    if (token === requestToken) loading.value = false;
  }
}

function chooseLanguage(next: SignalLanguage): void {
  if (language.value === next) return;
  language.value = next;
  void load();
}

const selectedId = ref<string | null>(null);
const copiedId = ref<string | null>(null);

function selectItem(item: NewsRow): void {
  selectedId.value = selectedId.value === item.id ? null : item.id;
}

function openArticle(item: NewsRow, event?: Event): void {
  event?.stopPropagation();
  if (!item.url) return;
  try {
    const a = document.createElement('a');
    a.href = item.url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    document.body.appendChild(a);
    a.click();
    a.remove();
  } catch {
    window.open(item.url, '_blank', 'noopener,noreferrer');
  }
}

async function copyArticle(item: NewsRow, event?: Event): Promise<void> {
  event?.stopPropagation();
  const textToCopy = item.url ? `${item.title}\n${item.url}` : item.title;
  try {
    if (navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(textToCopy);
    } else {
      const textarea = document.createElement('textarea');
      textarea.value = textToCopy;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      textarea.remove();
    }
    copiedId.value = item.id;
    setTimeout(() => {
      if (copiedId.value === item.id) copiedId.value = null;
    }, 2000);
  } catch {
    // Ignore clipboard errors
  }
}

function toggleOriginal(row: NewsRow): void {
  row.showOriginal = !row.showOriginal;
}

function articleLabel(item: NewsRow): string {
  return item.url === null ? item.title : `${item.title} (opens externally)`;
}

onMounted(() => {
  const current = context.interopHub.getCurrentContext(FDC3_CONTEXTS.instrument);
  if (current !== null) {
    const metadata = context.interopHub.getCurrentContextWithMetadata(FDC3_CONTEXTS.instrument);
    store.selectFromContext(current, metadata?.metadata ?? null);
  }
  void load();
});

watch(store.selected, () => {
  void load();
});

onBeforeUnmount(() => {
  requestToken += 1;
  signal.cancel(cancelKey);
});
</script>


<template>
  <section class="news-panel">
    <header class="panel-head">
      <div>
        <span class="eyebrow">SIGNAL NEWSWIRE · FINANCIAL NEWS</span>
        <h2>{{ symbol || 'No instrument' }}</h2>
        <p class="subtle">
          Remote retrieval by NAI SIGNAL. Translation is performed by the Linux service; every
          translated item can reveal its original-language source.
        </p>
      </div>
      <div class="head-meta">
        <ProvenanceBadge :meta="meta" show-detail />
        <div class="lang-switch" role="group" aria-label="News language">
          <button
            type="button"
            :class="{ active: language === 'cs' }"
            :aria-pressed="language === 'cs'"
            @click="chooseLanguage('cs')"
          >
            CZ
          </button>
          <button
            type="button"
            :class="{ active: language === 'en' }"
            :aria-pressed="language === 'en'"
            @click="chooseLanguage('en')"
          >
            EN
          </button>
        </div>
        <span class="count">{{ rows.length }} ITEMS</span>
      </div>
    </header>

    <div v-if="meta?.provenance === 'cached'" class="stale-strip" role="status">
      NAI SIGNAL is unavailable. Showing the last verified host cache; this is stale evidence,
      not a fresh result.
    </div>

    <div v-if="loading" class="state" role="status">
      <span class="eyebrow">LOADING</span>
      <p>requesting the NAI SIGNAL Newswire…</p>
    </div>
    <div v-else-if="error !== null && rows.length === 0" class="state state--error" role="status">
      <span class="eyebrow">UNAVAILABLE</span>
      <p>{{ error }}</p>
    </div>
    <ul v-else class="news-list">
      <li
        v-for="item in rows"
        :key="item.id"
        class="news-item"
        :class="{ 'news-item--selected': selectedId === item.id }"
        tabindex="0"
        role="button"
        :aria-pressed="selectedId === item.id"
        @click="selectItem(item)"
        @keydown.enter.prevent="openArticle(item)"
        @keydown.space.prevent="selectItem(item)"
      >
        <div class="news-head">
          <a
            v-if="item.url !== null"
            class="news-title"
            :href="item.url"
            target="_blank"
            rel="noopener noreferrer"
            :title="articleLabel(item)"
            @click.stop="openArticle(item, $event)"
          >
            {{ item.showOriginal ? item.originalTitle : item.title }}
          </a>
          <span v-else class="news-title">{{ item.showOriginal ? item.originalTitle : item.title }}</span>
          <span class="news-time mono">{{ formatAsOf(item.publishedAtMs) }}</span>
        </div>
        <div class="news-tags">
          <span class="news-source mono">{{ item.source }}</span>
          <span v-if="item.translated" class="translated-badge">TRANSLATED · NAI SIGNAL</span>
          <button
            v-if="item.translated"
            type="button"
            class="original-toggle"
            :aria-pressed="item.showOriginal"
            @click.stop="toggleOriginal(item)"
          >
            {{ item.showOriginal ? 'SHOW TRANSLATION' : 'SHOW ORIGINAL' }}
          </button>
          <div class="news-actions">
            <button
              v-if="item.url !== null"
              type="button"
              class="action-btn"
              title="Open article in external browser"
              @click.stop="openArticle(item, $event)"
            >
              OPEN ↗
            </button>
            <button
              type="button"
              class="action-btn"
              :class="{ 'action-btn--copied': copiedId === item.id }"
              title="Copy headline and link"
              @click.stop="copyArticle(item, $event)"
            >
              {{ copiedId === item.id ? 'COPIED!' : 'COPY' }}
            </button>
          </div>
        </div>
        <p v-if="item.summary && !item.showOriginal" class="news-summary">{{ item.summary }}</p>
        <p v-else-if="item.originalSummary" class="news-summary news-summary--original">
          {{ item.originalSummary }}
        </p>
      </li>
    </ul>

    <footer class="panel-footer">
      <span>
        News and translation are provided by the remote NAI SIGNAL service. Lattice records host
        evidence and explicit pins; it does not copy the SIGNAL datalake.
      </span>
      <span class="mono">NAI SIGNAL · {{ language.toUpperCase() }} · {{ meta?.provenance ?? 'no data' }}</span>
    </footer>
  </section>

</template>

<style scoped>
.news-panel {
  display: flex;
  flex-direction: column;
  gap: var(--nai-space-3);
  height: 100%;
  min-height: 0;
  padding: var(--nai-space-4);
  overflow: auto;
  background: var(--nai-panel);
}

.panel-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--nai-space-4);
  padding-bottom: var(--nai-space-3);
  border-bottom: 1px solid var(--nai-line);
}

.eyebrow {
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
  letter-spacing: 0.7px;
}

.panel-head h2 {
  margin: var(--nai-space-1) 0 0;
  font-family: var(--nai-font-mono);
  font-size: 16px;
}

.subtle {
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

.lang-switch {
  display: inline-flex;
  border: 1px solid var(--nai-line);
}

.lang-switch button {
  height: 20px;
  padding: 0 8px;
  border: 0;
  background: transparent;
  color: var(--nai-muted);
  font-family: var(--nai-font-mono);
  font-size: 9px;
  letter-spacing: 0.5px;
  cursor: pointer;
}

.lang-switch button + button {
  border-left: 1px solid var(--nai-line);
}

.lang-switch button.active {
  background: var(--nai-accent);
  color: var(--nai-bg);
}

.stale-strip {
  padding: var(--nai-space-2) var(--nai-space-3);
  border: 1px solid var(--nai-warn);
  background: color-mix(in srgb, var(--nai-warn) 12%, transparent);
  color: var(--nai-warn);
  font-family: var(--nai-font-mono);
  font-size: var(--nai-font-size-xs);
  line-height: 1.45;
}

.news-tags {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--nai-space-2);
  margin-top: var(--nai-space-1);
}

.translated-badge {
  padding: 1px 5px;
  border: 1px solid var(--nai-accent);
  color: var(--nai-accent);
  font-family: var(--nai-font-mono);
  font-size: 8px;
  letter-spacing: 0.4px;
}

.original-toggle {
  border: 0;
  background: transparent;
  color: var(--nai-dim);
  font-family: var(--nai-font-mono);
  font-size: 8px;
  letter-spacing: 0.4px;
  text-decoration: underline;
  cursor: pointer;
}

.original-toggle:hover {
  color: var(--nai-accent-strong);
}

.news-summary--original {
  color: var(--nai-dim);
  font-style: italic;
}


.news-list {
  display: flex;
  flex-direction: column;
  gap: var(--nai-space-2);
  margin: 0;
  padding: 0;
  list-style: none;
}

.news-item {
  position: relative;
  padding: var(--nai-space-3);
  border: 1px solid var(--nai-line);
  border-left: 3px solid transparent;
  background: var(--nai-panel-2);
  cursor: pointer;
  outline: none;
  transition: all 120ms ease;
  user-select: text;
  -webkit-user-select: text;
}

.news-item:hover {
  background: var(--nai-panel-3, color-mix(in srgb, var(--nai-panel-2) 80%, var(--nai-line)));
  border-color: var(--nai-line-strong, var(--nai-line));
}

.news-item:focus-visible {
  border-color: var(--nai-accent);
}

.news-item--selected {
  border-left-color: var(--nai-accent);
  background: color-mix(in srgb, var(--nai-accent) 8%, var(--nai-panel-2));
}

.news-tags {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--nai-space-2);
  margin-top: var(--nai-space-1);
}

.news-actions {
  display: inline-flex;
  align-items: center;
  gap: var(--nai-space-1);
  margin-left: auto;
}

.action-btn {
  padding: 1px 7px;
  border: 1px solid var(--nai-line-strong);
  background: var(--nai-panel);
  color: var(--nai-fg);
  font-family: var(--nai-font-mono);
  font-size: 9px;
  font-weight: 500;
  letter-spacing: 0.4px;
  cursor: pointer;
  border-radius: 0;
  transition: all 120ms ease;
}

.action-btn:hover {
  border-color: var(--nai-accent);
  color: var(--nai-accent);
}

.action-btn--copied {
  border-color: var(--nai-good, #22c55e);
  color: var(--nai-good, #22c55e);
  background: color-mix(in srgb, var(--nai-good, #22c55e) 15%, transparent);
}

.news-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--nai-space-4);
}

.news-title {
  color: var(--nai-fg);
  font-size: var(--nai-font-size-sm);
  font-weight: 600;
  text-decoration: none;
}

a.news-title:hover {
  color: var(--nai-accent-strong);
  text-decoration: underline;
}

.news-time {
  flex: none;
  color: var(--nai-dim);
  font-size: var(--nai-font-size-xs);
}

.news-source {
  margin-top: var(--nai-space-1);
  color: var(--nai-accent);
  font-size: var(--nai-font-size-xs);
}

.news-summary {
  margin-top: var(--nai-space-2);
  color: var(--nai-muted);
  font-size: var(--nai-font-size-sm);
  line-height: 1.5;
}

.state {
  display: flex;
  flex-direction: column;
  gap: var(--nai-space-2);
  padding: var(--nai-space-6);
  color: var(--nai-dim);
  font-size: var(--nai-font-size-sm);
  text-align: center;
}

.state--error {
  color: var(--nai-bad);
}

.panel-footer {
  display: flex;
  justify-content: space-between;
  gap: var(--nai-space-4);
  margin-top: auto;
  padding-top: var(--nai-space-2);
  border-top: 1px solid var(--nai-line);
  color: var(--nai-dim);
  font-size: var(--nai-font-size-xs);
}

.mono {
  font-family: var(--nai-font-mono);
}
</style>
