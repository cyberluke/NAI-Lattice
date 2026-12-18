import { markRaw, type Component } from 'vue';
import type { ModuleType } from './spec';
import LogTail from './log-tail/LogTail.vue';
import ComponentsPanel from './components/ComponentsPanel.vue';
import TracesPanel from './traces/TracesPanel.vue';
import HealthPanel from './health/HealthPanel.vue';
import StoragePanel from './storage/StoragePanel.vue';
import OverviewPanel from './overview/OverviewPanel.vue';
import ErrorIntelligence from './errors/ErrorIntelligence.vue';
import DiscoverPanel from './discover/DiscoverPanel.vue';
import HostPanel from './host/HostPanel.vue';
import ResourcesPanel from './resources/ResourcesPanel.vue';
import LusiAIOps from './aiops/LusiAIOps.vue';
import WidgetFabricPanel from './widgets/WidgetFabricPanel.vue';
import TopologyPanel from './topology/TopologyPanel.vue';
import ExecutionChain from './traces/ExecutionChain.vue';
import InteropDirectory from './interop/InteropDirectory.vue';
import InteropInspector from './interop/InteropInspector.vue';
import RemoteAppPanel from './interop/RemoteAppPanel.vue';
import Fdc3AppPanel from './interop/Fdc3AppPanel.vue';
import MarketsWatchlist from './markets/MarketsWatchlist.vue';
import MarketsChart from './markets/MarketsChart.vue';
import MarketsCompany from './markets/MarketsCompany.vue';
import MarketsNews from './markets/MarketsNews.vue';
import MarketsResearch from './markets/MarketsResearch.vue';

/**
 * Implementation registry for built-in modules. The manifest lives in
 * `manifests.json`; this map is the only place a module type is bound to its
 * Vue implementation. Every manifest type must have an entry (tested).
 */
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
  resources: markRaw(ResourcesPanel),
  'lusi-aiops': markRaw(LusiAIOps),
  widgets: markRaw(WidgetFabricPanel),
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
