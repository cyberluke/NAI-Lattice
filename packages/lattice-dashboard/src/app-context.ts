import type { InjectionKey } from 'vue';
import type { SerializedDockview } from 'dockview-core';
import type { ExtensionCatalog } from './extensions/catalog';
import type { ExtensionTelemetryBus } from './extensions/telemetry-bus';
import type { Fdc3Adapter } from './interop/adapter';
import type { FinosDirectoryClient } from './interop/directory';
import type { InteropEvidencePublisher } from './interop/evidence-publisher';
import type { Fdc3WebGateway } from './interop/fdc3-web/gateway';
import type { InteropPolicyClient } from './interop/fdc3-web/policy';
import type { LatticeInteropHub } from './interop/hub';
import type { InteropJournal } from './interop/journal';
import type { MarketsStore } from './markets/store';
import type { QueryClient } from './query/client';
import type { TracesClient } from './query/traces';
import type { SignalClient } from './signal/client';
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
  /** Same-origin NAI SIGNAL remote adapter (host owns HTTPS, cache, evidence). */
  signal: SignalClient;
  interop: Fdc3Adapter;
  interopHub: LatticeInteropHub;
  /**
   * Bounded redacted interop journal. Optional so lightweight test mounts can
   * provide only the services they exercise.
   */
  interopJournal?: InteropJournal;
  /** FINOS App Directory client; browser-safe, read-only and cached. */
  finosDirectory?: FinosDirectoryClient;
  /** Asynchronous, bounded canonical interoperability evidence publisher. */
  interopEvidence?: InteropEvidencePublisher;
  /** Host-owned approved-origin policy; fail-closed when unavailable. */
  interopPolicy?: InteropPolicyClient;
  /** Official FINOS WCP/DACP gateway for approved web applications. */
  fdc3Gateway?: Fdc3WebGateway;
  /** Markets workspace state; optional for non-markets module tests. */
  markets?: MarketsStore;
  investigation: InvestigationStore;
  extensions: ExtensionCatalog;
  extensionTelemetry: ExtensionTelemetryBus;
  /** Provided by the workspace dock so a panel mutation persists immediately. */
  workspacePersistence?: {
    saveNow(): void;
    /** Current Dockview layout for named layouts and export. */
    snapshot?(): SerializedDockview | null;
    /** Restores a validated layout; returns an error message on rejection. */
    restore?(layout: SerializedDockview): string | null;
    /** Discards the saved layout and rebuilds the canonical workspace. */
    reset?(): void;
  };
}

export const APP_CONTEXT_KEY: InjectionKey<LatticeAppContext> = Symbol('lattice.app.context');

/** Canonical global time selection; shared by every time-linked module. */
export const TIME_CONTEXT_KEY: InjectionKey<TimeContextStore> = Symbol('lattice.time.context');
