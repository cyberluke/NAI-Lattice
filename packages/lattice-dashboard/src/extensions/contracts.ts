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
  beehiveExecution: 'nai.beehive.execution',
  beehiveCache: 'nai.beehive.cache',
} as const;

export const LATTICE_INTENTS = {
  inspectTrace: 'InspectTrace',
  inspectInference: 'InspectInference',
  inspectModel: 'InspectModel',
  inspectProvider: 'InspectProvider',
  inspectExecutionChain: 'InspectExecutionChain',
  inspectCache: 'InspectCache',
  showResourceUtilization: 'ShowResourceUtilization',
} as const;

export type LatticeContextType = (typeof LATTICE_CONTEXTS)[keyof typeof LATTICE_CONTEXTS];
export type LatticeIntent = (typeof LATTICE_INTENTS)[keyof typeof LATTICE_INTENTS];

export interface Context {
  type: string;
  name?: string;
  id?: Record<string, string>;
  [key: string]: unknown;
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
}

export interface DirectoryApp {
  appId: string;
  name: string;
  title: string;
  version: string;
  vendor: { id: string; name: string };
  kind: 'builtin' | 'extension';
  moduleType?: string;
  moduleVersion?: string;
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
