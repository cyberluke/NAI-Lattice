import type { InjectionKey } from 'vue';
import type { ExtensionCatalog } from './extensions/catalog';
import type { ExtensionTelemetryBus } from './extensions/telemetry-bus';
import type { Fdc3Adapter } from './interop/adapter';
import type { LatticeInteropHub } from './interop/hub';
import type { QueryClient } from './query/client';
import type { TracesClient } from './query/traces';
import type { TelemetryFeed } from './telemetry/feed';
import type { SummaryStore } from './telemetry/summary';
import type { InvestigationStore } from './state/investigation';
import type { TimeContextStore } from './time/context';

/** Shared, document-scoped services. One SSE lease per document. */
export interface LatticeAppContext {
  feed: TelemetryFeed;
  summary: SummaryStore;
  query: QueryClient;
  traces: TracesClient;
  interop: Fdc3Adapter;
  interopHub: LatticeInteropHub;
  investigation: InvestigationStore;
  extensions: ExtensionCatalog;
  extensionTelemetry: ExtensionTelemetryBus;
  /** Provided by the workspace dock so a panel mutation persists immediately. */
  workspacePersistence?: { saveNow(): void };
}

export const APP_CONTEXT_KEY: InjectionKey<LatticeAppContext> = Symbol('lattice.app.context');

/** Canonical global time selection; shared by every time-linked module. */
export const TIME_CONTEXT_KEY: InjectionKey<TimeContextStore> = Symbol('lattice.time.context');
