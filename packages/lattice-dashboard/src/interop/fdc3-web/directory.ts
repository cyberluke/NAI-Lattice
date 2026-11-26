/**
 * Directory bridge for the official FINOS Desktop Agent server.
 *
 * The local Lattice hub remains the authority for local app metadata and local
 * intent execution. This adapter only projects those records into the official
 * Directory interface so the FINOS handlers can resolve intents and launch
 * approved web applications. It is not a second intent resolver: local intent
 * execution still goes through LatticeInteropHub.
 */

import {
  BasicDirectory,
  type Directory,
  type DirectoryApp,
  type DirectoryIntent,
} from '@finos/fdc3-web-impl';
import type { DirectoryApp as LatticeDirectoryApp } from '../../extensions/contracts';
import type { FinosRemoteApp } from '../directory';
import { INTEROP_FDC3_VERSION } from './policy';

const INTENT_CONTEXTS: Record<string, string[]> = {
  ViewChart: ['fdc3.instrument', 'fdc3.organization'],
  ViewInstrument: ['fdc3.instrument', 'fdc3.organization'],
  ViewNews: ['fdc3.instrument', 'fdc3.organization'],
  ViewQuote: ['fdc3.instrument', 'fdc3.organization'],
  ViewResearch: ['fdc3.instrument', 'fdc3.organization'],
  InspectTrace: ['nai.lattice.trace'],
  InspectExecutionChain: ['nai.lattice.trace'],
  ShowResourceUtilization: ['nai.lattice.component'],
  ResearchInstrument: ['nai.npilot.research'],
};

function localDetails(appId: string): DirectoryApp['details'] {
  // Never fetched: ServerContext.open intercepts local app ids before the
  // official OpenHandler would use the URL.
  return { url: `https://lattice.invalid/app/${encodeURIComponent(appId)}` };
}

export function toLocalDirectoryApp(app: LatticeDirectoryApp): DirectoryApp {
  const listensFor: Record<string, { displayName: string; contexts: string[] }> = {};
  for (const intent of app.intents) {
    listensFor[intent] = {
      displayName: intent,
      contexts: INTENT_CONTEXTS[intent] ?? [],
    };
  }
  return {
    appId: app.appId,
    title: app.title,
    description: app.title,
    version: app.version,
    type: 'web',
    // The App Directory contract uses two-component ranges; `3.0.0` is
    // rejected by the official BasicDirectory validator.
    fdc3Version: '3.0',
    details: localDetails(app.appId),
    interop: {
      intents: { listensFor },
      userChannels: {
        broadcasts: app.contexts.publishes.filter((type) => type !== '*'),
        listensFor: app.contexts.subscribes.filter((type) => type !== '*'),
      },
    },
  };
}

export function toRemoteDirectoryApp(app: FinosRemoteApp): DirectoryApp {
  const listensFor: Record<string, { displayName: string; contexts: string[] }> = {};
  for (const intent of app.intents) {
    listensFor[intent.intent] = {
      displayName: intent.displayName ?? intent.intent,
      contexts: intent.contexts,
    };
  }
  return {
    appId: app.appId,
    title: app.title,
    description: app.description,
    version: app.version,
    type: 'web',
    ...(app.fdc3Version !== null ? { fdc3Version: app.fdc3Version } : {}),
    details: { url: app.url },
    interop: {
      intents: { listensFor },
      userChannels: {
        listensFor: app.contexts,
      },
    },
  };
}

/**
 * The official handlers hold a Directory reference. The wrapper rebuilds the
 * official BasicDirectory when the approved remote set or the local catalog
 * changes, without re-creating the server or its channel state.
 */
export class MutableDirectory implements Directory {
  private readonly localProvider: () => LatticeDirectoryApp[];
  private remote: FinosRemoteApp[] = [];
  private basic: BasicDirectory;

  constructor(localProvider: () => LatticeDirectoryApp[], remote: FinosRemoteApp[] = []) {
    this.localProvider = localProvider;
    this.remote = remote;
    this.basic = this.build();
  }

  setRemoteApps(apps: FinosRemoteApp[]): void {
    this.remote = apps;
    this.basic = this.build();
  }

  refreshLocal(): void {
    this.basic = this.build();
  }

  retrieveAllApps(): DirectoryApp[] {
    return this.basic.retrieveAllApps();
  }

  retrieveApps(
    contextType: string | undefined,
    intentName: string | undefined,
    resultType: string | undefined,
  ): DirectoryApp[] {
    return this.basic.retrieveApps(contextType, intentName, resultType);
  }

  retrieveAllIntents(): DirectoryIntent[] {
    return this.basic.retrieveAllIntents();
  }

  retrieveIntents(
    contextType: string | undefined,
    intentName?: string | undefined,
    resultType?: string,
  ): DirectoryIntent[] {
    return this.basic.retrieveIntents(contextType, intentName, resultType);
  }

  retrieveAppsById(appId: string): DirectoryApp[] {
    return this.basic.retrieveAppsById(appId);
  }

  private build(): BasicDirectory {
    const local = this.localProvider().map(toLocalDirectoryApp);
    const remote = this.remote.map(toRemoteDirectoryApp);
    return new BasicDirectory([...local, ...remote], INTEROP_FDC3_VERSION);
  }
}
