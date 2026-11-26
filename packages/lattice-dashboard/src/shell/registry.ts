import { markRaw, type Component } from 'vue';
import type { ModuleType } from '../workspace/schema';
import LogTail from '../modules/log-tail/LogTail.vue';
import ComponentsPanel from '../modules/components/ComponentsPanel.vue';
import TracesPanel from '../modules/traces/TracesPanel.vue';
import HealthPanel from '../modules/health/HealthPanel.vue';
import StoragePanel from '../modules/storage/StoragePanel.vue';
import OverviewPanel from '../modules/overview/OverviewPanel.vue';
import ErrorIntelligence from '../modules/errors/ErrorIntelligence.vue';
import DiscoverPanel from '../modules/discover/DiscoverPanel.vue';
import HostPanel from '../modules/host/HostPanel.vue';
import TopologyPanel from '../modules/topology/TopologyPanel.vue';
import ExecutionChain from '../modules/traces/ExecutionChain.vue';
import InteropDirectory from '../modules/interop/InteropDirectory.vue';
import InteropInspector from '../modules/interop/InteropInspector.vue';
import RemoteAppPanel from '../modules/interop/RemoteAppPanel.vue';
import Fdc3AppPanel from '../modules/interop/Fdc3AppPanel.vue';
import MarketsWatchlist from '../modules/markets/MarketsWatchlist.vue';
import MarketsChart from '../modules/markets/MarketsChart.vue';
import MarketsCompany from '../modules/markets/MarketsCompany.vue';
import MarketsNews from '../modules/markets/MarketsNews.vue';
import MarketsResearch from '../modules/markets/MarketsResearch.vue';

/** Stable module type id -> implementation. Instance identity lives in params. */
export const MODULE_COMPONENTS: Record<ModuleType, Component> = markRaw({
  'log-tail': markRaw(LogTail),
  components: markRaw(ComponentsPanel),
  traces: markRaw(TracesPanel),
  health: markRaw(HealthPanel),
  storage: markRaw(StoragePanel),
  overview: markRaw(OverviewPanel),
  errors: markRaw(ErrorIntelligence),
  discover: markRaw(DiscoverPanel),
  host: markRaw(HostPanel),
  topology: markRaw(TopologyPanel),
  'execution-chain': markRaw(ExecutionChain),
  'interop-directory': markRaw(InteropDirectory),
  'interop-inspector': markRaw(InteropInspector),
  'remote-app': markRaw(RemoteAppPanel),
  'fdc3-app': markRaw(Fdc3AppPanel),
  'markets-watchlist': markRaw(MarketsWatchlist),
  'markets-chart': markRaw(MarketsChart),
  'markets-company': markRaw(MarketsCompany),
  'markets-news': markRaw(MarketsNews),
  'markets-research': markRaw(MarketsResearch),
});
