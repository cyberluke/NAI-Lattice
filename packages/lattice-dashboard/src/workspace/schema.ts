import type { SerializedDockview } from 'dockview-core';
import { isValidModuleId, isValidSemver } from '../extensions/manifest';
import { isApprovedFdc3App, type ApprovedFdc3App } from '../interop/fdc3-web/identity';
import { INTEROP_PREVIEW_PATH } from '../interop/fdc3-web/policy';
import { normalizeAppIdentifier } from '../interop/metadata';
import { validateRemoteAppUrl } from '../interop/remote-url';
import { MODULE_TYPES, type ModuleType } from '../modules/spec';
import { MODULE_TITLES } from '../modules/manifests';

export { MODULE_TYPES, MODULE_TITLES };
export type { ModuleType };

/*
 * v2 is the clean pre-release identity break: v1 layouts can contain removed
 * LUSI/CyberLuke's BEEHIVE extension versions whose package ids no longer exist. No
 * migration is performed; the canonical seed is loaded once and the old key is
 * left untouched for recovery.
 */
export const WORKSPACE_STORAGE_KEY = 'nai.lattice.workspace.v2';
export const WORKSPACE_CORRUPT_KEY = `${WORKSPACE_STORAGE_KEY}.corrupt`;
/**
 * v4 adds Host & GPU (right group) and Topology (bottom group). A schema bump
 * resets once with a visible notice: applying an older layout would silently
 * hide both new modules.
 *
 * Execution Chain is additive inside v4: it is validated as a known module and
 * seeded into fresh/reset layouts, while an existing v4 layout stays untouched.
 * Adding it must not invalidate a saved workspace (§ standalone module contract).
 */
export const WORKSPACE_VERSION = 4;

export const EXTENSION_MODULE_TYPE = 'extension' as const;

/**
 * A persisted remote FINOS web app. This is intentionally not a signed
 * extension identity: it is third-party web content launched explicitly by the
 * user in a cross-origin sandbox.
 */
export interface RemoteAppDescriptor {
  /** FINOS App Directory appId, recorded for display and the external-agent path. */
  appId: string;
  title: string;
  url: string;
  origin: string;
  /**
   * Optional same-origin host preview document. When present, the panel frames
   * this document instead of the remote URL, so an unapproved origin can still
   * be shown display-only without widening the dashboard `frame-src` policy.
   */
  previewPath?: string;
}

/**
 * Builds the persisted remote descriptor from an interop context. Unknown
 * fields are not copied; the optional host preview path is validated by
 * `isRemoteAppDescriptor`.
 */
export function remoteAppDescriptorFromContext(
  incoming: Record<string, unknown>,
): RemoteAppDescriptor | null {
  const descriptor = {
    appId: incoming['appId'],
    title: incoming['title'],
    url: incoming['url'],
    origin: incoming['origin'],
    ...(incoming['previewPath'] !== undefined
      ? { previewPath: incoming['previewPath'] }
      : {}),
  };
  return isRemoteAppDescriptor(descriptor) ? descriptor : null;
}

export function isRemoteAppDescriptor(value: unknown): value is RemoteAppDescriptor {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  const identifier = normalizeAppIdentifier({ appId: raw['appId'] });
  const title = raw['title'];
  const url = raw['url'];
  const origin = raw['origin'];
  if (identifier === null || typeof title !== 'string' || title.trim().length === 0 || title.length > 200) {
    return false;
  }
  if (typeof origin !== 'string' || origin.length === 0 || origin.length > 300) return false;
  const checked = validateRemoteAppUrl(url);
  if (!checked.ok || checked.origin !== origin) return false;
  if (raw['previewPath'] !== undefined && raw['previewPath'] !== INTEROP_PREVIEW_PATH) {
    return false;
  }
  return true;
}

export interface BuiltinModuleParams {
  /** Stable module type; survives persistence and versioning. */
  moduleType: ModuleType;
  /** Unique panel instance; the Dockview panel id. */
  instanceId: string;
  /** Present only for `remote-app`; the display-only remote descriptor. */
  remote?: RemoteAppDescriptor;
  /** Present only for `fdc3-app`; the approved interoperable descriptor. */
  fdc3App?: ApprovedFdc3App;
}

/**
 * A panel backed by an independently installed `nai.module.v1` package. The
 * identity and config are persisted with the workspace; the implementation is
 * never imported into the Lattice bundle.
 */
export interface ExtensionModuleParams {
  moduleType: typeof EXTENSION_MODULE_TYPE;
  instanceId: string;
  extensionId: string;
  extensionName: string;
  extensionVersion: string;
  config?: Record<string, unknown>;
  /** Immediate previous active version for an explicit rollback. */
  previousVersion?: string;
  /** Per-version configuration snapshots; never mutate old entries in place. */
  versionConfigs?: Record<string, Record<string, unknown>>;
}

export type ModuleParams = BuiltinModuleParams | ExtensionModuleParams;

export function isModuleType(value: unknown): value is ModuleType {
  return typeof value === 'string' && (MODULE_TYPES as readonly string[]).includes(value);
}

export function isBuiltinModuleParams(value: unknown): value is BuiltinModuleParams {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  const moduleType = raw['moduleType'];
  if (!isModuleType(moduleType)) return false;
  if (typeof raw['instanceId'] !== 'string' || raw['instanceId'].length === 0) return false;
  if (moduleType === 'remote-app') {
    return raw['fdc3App'] === undefined && isRemoteAppDescriptor(raw['remote']);
  }
  if (moduleType === 'fdc3-app') {
    return raw['remote'] === undefined && isApprovedFdc3App(raw['fdc3App']);
  }
  return raw['remote'] === undefined && raw['fdc3App'] === undefined;
}

export function isExtensionModuleParams(value: unknown): value is ExtensionModuleParams {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  return (
    raw['moduleType'] === EXTENSION_MODULE_TYPE &&
    typeof raw['instanceId'] === 'string' &&
    raw['instanceId'].length > 0 &&
    typeof raw['extensionId'] === 'string' &&
    isValidModuleId(raw['extensionId']) &&
    typeof raw['extensionName'] === 'string' &&
    raw['extensionName'].length > 0 &&
    typeof raw['extensionVersion'] === 'string' &&
    isValidSemver(raw['extensionVersion']) &&
    (raw['config'] === undefined ||
      (raw['config'] !== null && typeof raw['config'] === 'object' && !Array.isArray(raw['config']))) &&
    (raw['previousVersion'] === undefined ||
      (typeof raw['previousVersion'] === 'string' && isValidSemver(raw['previousVersion']))) &&
    (raw['versionConfigs'] === undefined ||
      (raw['versionConfigs'] !== null &&
        typeof raw['versionConfigs'] === 'object' &&
        !Array.isArray(raw['versionConfigs']) &&
        Object.entries(raw['versionConfigs'] as Record<string, unknown>).every(
          ([version, config]) =>
            isValidSemver(version) &&
            config !== null &&
            typeof config === 'object' &&
            !Array.isArray(config),
        )))
  );
}

export function isModuleParams(value: unknown): value is ModuleParams {
  return isBuiltinModuleParams(value) || isExtensionModuleParams(value);
}

export function seedInstanceId(type: ModuleType): string {
  return `${type}@1`;
}

export function nextInstanceId(type: ModuleType, existing: Iterable<string>): string {
  const known = new Set(existing);
  let index = 2;
  while (known.has(`${type}@${index}`)) index += 1;
  return `${type}@${index}`;
}

export function nextExtensionInstanceId(extensionId: string, existing: Iterable<string>): string {
  const known = new Set(existing);
  let index = 1;
  while (known.has(`${extensionId}@${index}`)) index += 1;
  return `${extensionId}@${index}`;
}

export interface PersistedWorkspace {
  version: number;
  savedAt: string;
  layout: SerializedDockview;
}

export type WorkspaceResetReason =
  | 'malformed-json'
  | 'invalid-shape'
  | 'version-mismatch'
  | 'unknown-module';

export interface WorkspaceLoadResult {
  layout: SerializedDockview | null;
  reason: WorkspaceResetReason | 'missing' | 'ok';
  notice: string | null;
  /** Raw value to archive for diagnosis before the key is cleared. */
  corruptRaw: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Validates a persisted workspace before Dockview ever sees it. A layout that
 * references an unknown module type or a missing instance id is rejected as a
 * whole, so a stale module cannot crash the shell on restore.
 */
export function validateLayout(layout: unknown): WorkspaceResetReason | null {
  if (!isRecord(layout)) return 'invalid-shape';
  if (!isRecord(layout['grid'])) return 'invalid-shape';
  if (!isRecord((layout['grid'] as Record<string, unknown>)['root'])) return 'invalid-shape';
  const panels = layout['panels'];
  if (!isRecord(panels)) return 'invalid-shape';
  const entries = Object.entries(panels);
  if (entries.length === 0) return 'invalid-shape';
  for (const [panelId, panel] of entries) {
    if (!isRecord(panel)) return 'invalid-shape';
    // Dockview's serialized panel state names the content renderer
    // `contentComponent`; anything else cannot be rehydrated by fromJSON.
    if (panel['contentComponent'] !== 'module') return 'invalid-shape';
    const params = panel['params'];
    if (!isModuleParams(params)) return 'unknown-module';
    if (params.instanceId !== panelId) return 'invalid-shape';
  }
  return null;
}

export function decodeWorkspace(raw: string | null): WorkspaceLoadResult {
  if (raw === null) {
    return { layout: null, reason: 'missing', notice: null, corruptRaw: null };
  }
  if (raw.length > 4_000_000) {
    return {
      layout: null,
      reason: 'invalid-shape',
      notice: 'Saved workspace was too large and has been reset to the canonical layout.',
      corruptRaw: raw,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return {
      layout: null,
      reason: 'malformed-json',
      notice: 'Saved workspace was malformed and has been reset to the canonical layout.',
      corruptRaw: raw,
    };
  }
  if (!isRecord(parsed)) {
    return {
      layout: null,
      reason: 'invalid-shape',
      notice: 'Saved workspace had an invalid shape and has been reset to the canonical layout.',
      corruptRaw: raw,
    };
  }
  const version = parsed['version'];
  if (version !== WORKSPACE_VERSION) {
    return {
      layout: null,
      reason: 'version-mismatch',
      notice: `Saved workspace schema version ${String(
        version,
      )} was migrated: the canonical layout for version ${WORKSPACE_VERSION} was restored. Your previous layout is archived and was not applied.`,
      corruptRaw: raw,
    };
  }
  const layout = parsed['layout'];
  const invalid = validateLayout(layout);
  if (invalid !== null) {
    return {
      layout: null,
      reason: invalid,
      notice:
        invalid === 'unknown-module'
          ? 'Saved workspace referenced an unknown module; the canonical layout was restored.'
          : 'Saved workspace could not be validated and has been reset to the canonical layout.',
      corruptRaw: raw,
    };
  }
  return {
    layout: layout as SerializedDockview,
    reason: 'ok',
    notice: null,
    corruptRaw: null,
  };
}

export function encodeWorkspace(layout: SerializedDockview, savedAt: string): string {
  const payload: PersistedWorkspace = { version: WORKSPACE_VERSION, savedAt, layout };
  return JSON.stringify(payload);
}

