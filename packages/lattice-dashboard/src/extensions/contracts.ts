/**
 * FDC3-shaped interoperability vocabulary shared by Lattice and its analytical
 * extensions.
 *
 * The names are product-neutral and stable. An extension declares the contexts
 * it publishes/subscribes and the intents it raises/handles in `module.json`;
 * the shell resolves them through the local desktop-agent hub and, when an
 * external FDC3 agent is present, mirrors trace context to it.
 *
 * This is the supported subset, not a claim of full FDC3 DesktopAgent
 * conformance. The subset and its limits are documented in
 * docs/MODULE-EXTENSION-CONTRACT.md.
 */

export const LATTICE_CONTEXTS = {
  trace: 'nai.lattice.trace',
  component: 'nai.lattice.component',
  timeRange: 'nai.lattice.time-range',
  logSelection: 'nai.lattice.logSelection',
  lusiModel: 'nai.lusi.model',
  lusiInference: 'nai.lusi.inference',
  lusiProvider: 'nai.lusi.provider',
  hiveExecution: 'nai.cyberlukes-beehive.execution',
  hiveCache: 'nai.cyberlukes-beehive.cache',
  /** Transient request for the N-Pilot research surface (not a standard context). */
  npilotResearch: 'nai.npilot.research',
  /** Transient descriptor used to open a remote third-party web app panel. */
  remoteApp: 'nai.lattice.remoteApp',
  /** Transient descriptor used to open an approved interoperable FDC3 app. */
  fdc3App: 'nai.lattice.fdc3App',
  /**
   * Versioned NAI SIGNAL research handoffs. Each payload carries
   * `schemaVersion: 1`, the immutable SIGNAL `snapshotId` and stable external
   * references; it never carries a copied article body or the remote datalake.
   */
  signalResearch: 'nai.signal.research',
  signalRelationship: 'nai.signal.relationship',
  signalDocument: 'nai.signal.document',
  signalDossier: 'nai.signal.dossier',
  signalMedia: 'nai.signal.media',
} as const;

/** Schema version for every `nai.signal.*` context payload. */
export const SIGNAL_CONTEXT_SCHEMA_VERSION = 1 as const;

/**
 * Standard FDC3 contexts used by the Markets workspace. Keeping the standard
 * names (rather than product-specific aliases) is what lets an external FINOS
 * FDC3 app raise ViewChart/ViewInstrument/ViewNews against Lattice.
 */
export const FDC3_CONTEXTS = {
  instrument: 'fdc3.instrument',
  organization: 'fdc3.organization',
  timeRange: 'fdc3.timeRange',
} as const;

export const LATTICE_INTENTS = {
  inspectTrace: 'InspectTrace',
  inspectInference: 'InspectInference',
  inspectModel: 'InspectModel',
  inspectProvider: 'InspectProvider',
  inspectExecutionChain: 'InspectExecutionChain',
  inspectCache: 'InspectCache',
  showResourceUtilization: 'ShowResourceUtilization',
  /** Standard FDC3 intents resolved by the Markets workspace. */
  viewInstrument: 'ViewInstrument',
  viewChart: 'ViewChart',
  viewNews: 'ViewNews',
  viewQuote: 'ViewQuote',
  viewResearch: 'ViewResearch',
  /** Lattice-scoped research handoff; carries nai.npilot.research. */
  researchInstrument: 'ResearchInstrument',
  /** NAI SIGNAL surfaces. Instrument/organization still use standard contexts. */
  viewSignalResearch: 'ViewSignalResearch',
  viewSignalRelationship: 'ViewSignalRelationship',
  viewSignalDossier: 'ViewSignalDossier',
  viewSignalMedia: 'ViewSignalMedia',
} as const;

export type LatticeContextType = (typeof LATTICE_CONTEXTS)[keyof typeof LATTICE_CONTEXTS];
export type LatticeIntent = (typeof LATTICE_INTENTS)[keyof typeof LATTICE_INTENTS];

export interface Context {
  type: string;
  name?: string;
  id?: Record<string, string>;
  [key: string]: unknown;
}

/**
 * FDC3 3.0 AppIdentifier. `appId` is always required; `instanceId` addresses a
 * specific application instance. This mirrors the standard type while staying
 * JSON-safe at the Lattice bridge boundary.
 */
export interface AppIdentifier {
  appId: string;
  instanceId?: string;
  desktopAgent?: string;
}

/** FDC3 3.0 detached JWS metadata. Preserved, never verified by the local hub. */
export interface DetachedSignature {
  protected: string;
  signature: string;
}

/** FDC3 3.0 anti-replay claims; MUST accompany a signature. */
export interface AntiReplayClaims {
  iat: number;
  exp: number;
  jti: string;
}

/**
 * FDC3 3.0 AppProvidableContextMetadata. `traceId` is forwarded unchanged when
 * provided; the Desktop Agent generates one when absent.
 */
export interface AppProvidableContextMetadata {
  traceId?: string;
  signature?: DetachedSignature;
  antiReplay?: AntiReplayClaims;
  custom?: Record<string, unknown>;
}

/**
 * FDC3 3.0 delivered ContextMetadata. `timestamp` is the ISO-8601 wire form of
 * the standard's Date. `traceId` is the FDC3 workflow trace and is deliberately
 * separate from a Lattice/W3C trace id carried inside a context payload.
 */
export interface ContextMetadata {
  source: AppIdentifier;
  timestamp: string;
  traceId: string;
  signature?: DetachedSignature;
  antiReplay?: AntiReplayClaims;
  custom?: Record<string, unknown>;
}

export interface ContextWithMetadata {
  context: Context;
  metadata: ContextMetadata;
}

const CONTEXT_TYPE_RE = /^[A-Za-z][A-Za-z0-9.-]*$/;
const INTENT_RE = /^[A-Z][A-Za-z0-9]*$/;
const MAX_CONTEXT_BYTES = 64 * 1024;

export function isValidContextType(value: string): boolean {
  return CONTEXT_TYPE_RE.test(value) && value.length <= 120;
}

export function isValidIntentName(value: string): boolean {
  return INTENT_RE.test(value) && value.length <= 80;
}

/**
 * Validates an FDC3 context crossing the sandbox boundary. Contexts are
 * application-level messages, never a telemetry transport: the payload stays
 * small and contains no record arrays.
 */
export function validateContext(
  raw: unknown,
  maxBytes = MAX_CONTEXT_BYTES,
): { ok: true; context: Context } | { ok: false; error: string } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'context must be an object' };
  }
  const candidate = raw as Record<string, unknown>;
  const type = candidate['type'];
  if (typeof type !== 'string' || !isValidContextType(type)) {
    return { ok: false, error: 'context.type must be a valid FDC3 context type' };
  }
  let encoded: string;
  try {
    encoded = JSON.stringify(candidate);
  } catch {
    return { ok: false, error: 'context must be JSON-serializable' };
  }
  if (encoded.length > maxBytes) {
    return { ok: false, error: `context exceeds ${maxBytes} bytes` };
  }
  return { ok: true, context: candidate as Context };
}

export function createContext(
  type: LatticeContextType | string,
  data: Record<string, unknown> = {},
): Context {
  return { type, ...data };
}

export interface AppMetadata {
  appId: string;
  instanceId?: string;
  name?: string;
  version?: string;
  title?: string;
  description?: string;
  vendor?: string;
  tooltip?: string;
  icons?: Array<{ src: string }>;
}

export interface IntentResolution {
  source: AppMetadata;
  intent: string;
  getResult(): Promise<unknown>;
  /** FDC3 3.0: metadata for the (one-way, local) intent result. */
  getResultMetadata(): Promise<ContextMetadata>;
}

export interface DirectoryApp {
  appId: string;
  name: string;
  title: string;
  version: string;
  vendor: { id: string; name: string };
  /**
   * `builtin` and `extension` are local Lattice apps. `remote` is a FINOS
   * directory web app and is never launched as a signed extension.
   */
  kind: 'builtin' | 'extension' | 'remote';
  moduleType?: string;
  moduleVersion?: string;
  /** Declared FDC3 version range from an App Directory record, when present. */
  fdc3Version?: string;
  /** Remote web-app origin; never present for signed local extensions. */
  origin?: string;
  intents: string[];
  contexts: { publishes: string[]; subscribes: string[] };
  capabilities: string[];
  available: boolean;
  unavailableReason?: string;
}

export interface DirectoryIntent {
  intent: string;
  apps: DirectoryApp[];
}
