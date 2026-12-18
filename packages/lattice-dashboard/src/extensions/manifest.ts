/**
 * `nai.module.v1` — the public analytical-extension manifest.
 *
 * This is the contract a vendor package ships inside its own directory. It is
 * deliberately independent of Vue, Dockview and the Lattice source tree: the
 * shell validates the manifest, serves the package from the host and executes
 * its entry point inside a capability-scoped sandbox.
 *
 * The validator is strict on purpose. An extension that requests an unknown
 * capability, points outside its own package or declares an entry it does not
 * hash must be visible as incompatible instead of silently trusted.
 */

export const MODULE_MANIFEST_SCHEMA = 'nai.module.v1' as const;
export const MODULE_THEME_CONTRACT = 'nai.theme.v1' as const;
export const MODULE_SDK_PROTOCOL = 'nai.module.sdk.v1' as const;
export const MODULE_SDK_VERSION = 1 as const;

export const EXTENSION_CAPABILITIES = [
  'telemetry.read',
  'telemetry.subscribe',
  'fdc3.broadcast',
  'fdc3.intent',
  'investigation.read',
  'investigation.control',
  'workspace.config',
  'catalog.open',
  // Read-only host observation: the shell fetches the sanitised sample and
  // returns it over the bridge. The sandbox never receives a network handle.
  'host.metrics.read',
  // Bounded N-Pilot AIOps handoff (diagnose/plan/apply). The shell owns the
  // injected bridge, approval boundary and result sanitation.
  'aiops.request',
  'ticker.read',
  'ticker.control',
  // Declares composable toolbar widgets and publishes their typed values via
  // the host widget fabric. The sandbox never renders a native toolbar item.
  'widgets.publish',
  // NAI SIGNAL is remote. A sandbox never receives a URL, token or fetch
  // primitive; these capabilities gate typed host methods only.
  'signal.read',
  'signal.stream',
  'signal.pin',
  'signal.render',
  'external.open',
] as const;

export type ExtensionCapability = (typeof EXTENSION_CAPABILITIES)[number];

export type ConfigField =
  | {
      type: 'string';
      title: string;
      description?: string;
      default?: string;
      maxLength?: number;
      pattern?: string;
    }
  | {
      type: 'number';
      title: string;
      description?: string;
      default?: number;
      min?: number;
      max?: number;
    }
  | {
      type: 'boolean';
      title: string;
      description?: string;
      default?: boolean;
    }
  | {
      type: 'enum';
      title: string;
      description?: string;
      default?: string;
      values: string[];
    };

export interface ModuleConfigSchema {
  type: 'object';
  properties: Record<string, ConfigField>;
  additionalProperties?: false;
}

export interface ExtensionDataSource {
  /** Stable data-plane identifier, for example `lattice.telemetry`. */
  id: string;
  /** Required sources make the module report `degraded` when absent. */
  required: boolean;
  detail?: string;
}

/**
 * Optional vendor wordmark rendered in the module's Dockview tab. Paths are
 * package-relative, must be listed in `integrity.files` and must be a
 * transparency-capable image. The shell only renders artwork whose manifest
 * passed both integrity and publisher verification.
 */
export interface ExtensionTabArtwork {
  /** Used when no theme-specific variant is supplied. */
  default?: string;
  /** Variant authored for a light workspace background. */
  light?: string;
  /** Variant authored for a dark workspace background. */
  dark?: string;
}

export interface ExtensionBranding {
  tabArtwork?: ExtensionTabArtwork;
}

export type ExtensionWidgetPresentation =
  | 'metric'
  | 'status'
  | 'ticker'
  | 'sparkline'
  | 'counter';

export type ExtensionWidgetCategory =
  | 'hardware'
  | 'inference'
  | 'market'
  | 'signal'
  | 'lattice'
  | 'extension';

/**
 * A declarative toolbar widget. It is data, not a component: the desktop shell
 * owns typography, layout, animation and overflow. `channels` are typed value
 * ids the extension publishes through `widgets.publish`; `primaryChannel` is
 * the compact value used by a metric/status rendering.
 */
export interface ExtensionWidgetDescriptor {
  id: string;
  provider: string;
  title: string;
  description: string;
  category: ExtensionWidgetCategory;
  presentation: ExtensionWidgetPresentation[];
  channels: string[];
  primaryChannel: string;
  sizing: {
    minWidth: number;
    preferredWidth: number;
    /** Higher wins when the toolbar has to shed widgets to fit. */
    priority: number;
    collapsible: boolean;
  };
  actions: Array<{
    id: string;
    label: string;
    kind: 'open-dashboard' | 'open-module';
    target: string;
  }>;
}

export interface ExtensionManifest {
  schema: typeof MODULE_MANIFEST_SCHEMA;
  id: string;
  name: string;
  description: string;
  version: string;
  vendor: { id: string; name: string };
  /** Publisher identity asserted by `module.sig` (Ed25519 over module.json). */
  publisher?: { vendorId: string; keyId: string; algorithm: 'ed25519' };
  product: string;
  minLatticeVersion: string;
  /** Optional SDK contract requirement; defaults to the current SDK protocol. */
  sdk?: { protocol: string; minVersion: number };
  /** Native host features the module requires (not shell capabilities). */
  requiresHostCapabilities: string[];
  /**
   * NAI SIGNAL declaration. `service` is fixed; `renderer` names the released
   * peer-mesh renderer profile the module loads through the host's pinned
   * renderer namespace. The sandbox itself still has `connect-src 'none'`.
   */
  signal?: {
    service: 'nai.signal';
    renderer?: string;
  };
  entry: string;
  integrity: {
    algorithm: 'sha256';
    files: Record<string, string>;
  };
  themeContract: typeof MODULE_THEME_CONTRACT;
  /** Optional tab wordmark; absent means the textual title is the only title. */
  branding?: ExtensionBranding;
  minSize: { width: number; height: number };
  capabilities: ExtensionCapability[];
  fdc3: {
    contexts: { publishes: string[]; subscribes: string[] };
    intents: { raises: string[]; handles: string[] };
  };
  dataSources: ExtensionDataSource[];
  lifecycle: { activation: 'lazy' | 'eager' };
  config?: { schema: ModuleConfigSchema };
  /** Declarative toolbar widgets; requires the `widgets.publish` capability. */
  widgets?: ExtensionWidgetDescriptor[];
}

export type ManifestValidation =
  | { ok: true; manifest: ExtensionManifest; warnings: string[] }
  | { ok: false; errors: string[]; warnings: string[] };

const ID_RE = /^[a-z][a-z0-9]*(\.[a-z0-9][a-z0-9-]*)+$/;
const VENDOR_RE = /^[a-z][a-z0-9-]*$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const CONTEXT_RE = /^[A-Za-z][A-Za-z0-9.-]*$/;
const INTENT_RE = /^[A-Z][A-Za-z0-9]*$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const ARTWORK_EXTENSION_RE = /\.(png|svg|webp)$/;
const MAX_FILES = 256;
const MAX_ENTRY_LENGTH = 260;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) return null;
  return value as string[];
}

/** Package-relative paths only: no drive, UNC, absolute segment or traversal. */
export function isSafePackagePath(value: string): boolean {
  if (value.length === 0 || value.length > MAX_ENTRY_LENGTH) return false;
  if (value.startsWith('/') || value.startsWith('\\')) return false;
  if (value.includes('\\') || value.includes(':') || value.includes('%')) return false;
  const segments = value.split('/');
  return segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

export function isValidModuleId(value: string): boolean {
  return ID_RE.test(value);
}

export function isValidSemver(value: string): boolean {
  return SEMVER_RE.test(value);
}

function parseSemverCore(value: string): number[] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(value);
  if (match === null) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Numeric semver comparison. Build metadata is ignored; prerelease sorts before release. */
export function compareSemver(a: string, b: string): number {
  const ac = parseSemverCore(a);
  const bc = parseSemverCore(b);
  if (ac === null || bc === null) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (ac[i] !== bc[i]) return ac[i] < bc[i] ? -1 : 1;
  }
  const aPre = a.includes('-');
  const bPre = b.includes('-');
  if (aPre !== bPre) return aPre ? -1 : 1;
  return 0;
}

export function isCompatibleWith(
  manifest: Pick<ExtensionManifest, 'minLatticeVersion'>,
  latticeVersion: string,
): boolean {
  return compareSemver(manifest.minLatticeVersion, latticeVersion) <= 0;
}

/**
 * Frontend half of the SDK contract. The host also evaluates this field and is
 * authoritative for the package decision; this check keeps the shell from
 * launching a module whose bridge contract it cannot implement.
 */
export function isSdkCompatibleWith(
  manifest: Pick<ExtensionManifest, 'sdk'>,
  protocol: string = MODULE_SDK_PROTOCOL,
  version: number = MODULE_SDK_VERSION,
): boolean {
  if (manifest.sdk === undefined) return true;
  if (manifest.sdk.protocol !== protocol) return false;
  return manifest.sdk.minVersion <= version;
}

function validateConfigSchema(raw: unknown, errors: string[]): ModuleConfigSchema | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    errors.push('config must be an object');
    return undefined;
  }
  if (raw['type'] !== 'object') {
    errors.push('config.type must be "object"');
    return undefined;
  }
  if (raw['additionalProperties'] !== undefined && raw['additionalProperties'] !== false) {
    errors.push('config.additionalProperties may only be false');
  }
  if (!isRecord(raw['properties'])) {
    errors.push('config.properties must be an object');
    return undefined;
  }
  const properties: Record<string, ConfigField> = {};
  for (const [key, fieldRaw] of Object.entries(raw['properties'])) {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(key)) {
      errors.push(`config property "${key}" has an invalid name`);
      continue;
    }
    if (!isRecord(fieldRaw)) {
      errors.push(`config property "${key}" must be an object`);
      continue;
    }
    const type = fieldRaw['type'];
    const title = asString(fieldRaw['title']);
    if (title === null || title.trim().length === 0) {
      errors.push(`config property "${key}" requires a title`);
      continue;
    }
    const description = asString(fieldRaw['description']) ?? undefined;
    switch (type) {
      case 'string': {
        const def = fieldRaw['default'];
        if (def !== undefined && typeof def !== 'string') {
          errors.push(`config property "${key}".default must be a string`);
        }
        const maxLength = fieldRaw['maxLength'];
        if (maxLength !== undefined && (typeof maxLength !== 'number' || maxLength <= 0)) {
          errors.push(`config property "${key}".maxLength must be a positive number`);
        }
        const pattern = fieldRaw['pattern'];
        if (pattern !== undefined && typeof pattern !== 'string') {
          errors.push(`config property "${key}".pattern must be a string`);
        }
        properties[key] = {
          type: 'string',
          title,
          ...(description !== undefined ? { description } : {}),
          ...(typeof def === 'string' ? { default: def } : {}),
          ...(typeof maxLength === 'number' ? { maxLength } : {}),
          ...(typeof pattern === 'string' ? { pattern } : {}),
        };
        break;
      }
      case 'number': {
        const def = fieldRaw['default'];
        if (def !== undefined && (typeof def !== 'number' || !Number.isFinite(def))) {
          errors.push(`config property "${key}".default must be a finite number`);
        }
        for (const bound of ['min', 'max'] as const) {
          const value = fieldRaw[bound];
          if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
            errors.push(`config property "${key}".${bound} must be a finite number`);
          }
        }
        properties[key] = {
          type: 'number',
          title,
          ...(description !== undefined ? { description } : {}),
          ...(typeof def === 'number' ? { default: def } : {}),
          ...(typeof fieldRaw['min'] === 'number' ? { min: fieldRaw['min'] } : {}),
          ...(typeof fieldRaw['max'] === 'number' ? { max: fieldRaw['max'] } : {}),
        };
        break;
      }
      case 'boolean': {
        const def = fieldRaw['default'];
        if (def !== undefined && typeof def !== 'boolean') {
          errors.push(`config property "${key}".default must be a boolean`);
        }
        properties[key] = {
          type: 'boolean',
          title,
          ...(description !== undefined ? { description } : {}),
          ...(typeof def === 'boolean' ? { default: def } : {}),
        };
        break;
      }
      case 'enum': {
        const values = asStringArray(fieldRaw['values']);
        if (values === null || values.length === 0) {
          errors.push(`config property "${key}".values must be a non-empty string array`);
          continue;
        }
        const def = fieldRaw['default'];
        if (def !== undefined && (typeof def !== 'string' || !values.includes(def))) {
          errors.push(`config property "${key}".default must be one of its values`);
        }
        properties[key] = {
          type: 'enum',
          title,
          values,
          ...(description !== undefined ? { description } : {}),
          ...(typeof def === 'string' ? { default: def } : {}),
        };
        break;
      }
      default:
        errors.push(`config property "${key}" has unsupported type ${String(type)}`);
    }
  }
  return { type: 'object', properties, ...(raw['additionalProperties'] === false ? { additionalProperties: false } : {}) };
}

export function defaultsFromSchema(schema: ModuleConfigSchema): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(schema.properties)) {
    if (field.default !== undefined) config[key] = field.default;
  }
  return config;
}

/** Returns the default config declared by the schema (no invented values). */
export function defaultModuleConfig(manifest: ExtensionManifest): Record<string, unknown> {
  if (manifest.config === undefined) return {};
  return defaultsFromSchema(manifest.config.schema);
}

/**
 * Validates saved or incoming config against a schema. Unknown keys are dropped
 * (never sent to the module), invalid values are reported.
 */
export function validateConfigValues(
  schema: ModuleConfigSchema,
  raw: unknown,
): { ok: true; config: Record<string, unknown> } | { ok: false; errors: string[] } {
  if (raw === undefined || raw === null) return { ok: true, config: defaultsFromSchema(schema) };
  if (!isRecord(raw)) return { ok: false, errors: ['config must be an object'] };
  const errors: string[] = [];
  const config: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(schema.properties)) {
    const value = raw[key];
    if (value === undefined) {
      if (field.default !== undefined) config[key] = field.default;
      continue;
    }
    switch (field.type) {
      case 'string':
        if (typeof value !== 'string') errors.push(`${key} must be a string`);
        else if (field.maxLength !== undefined && value.length > field.maxLength) {
          errors.push(`${key} exceeds ${field.maxLength} characters`);
        } else config[key] = value;
        // `pattern` is descriptive metadata only. The host never executes a
        // vendor-supplied regular expression in the trusted shell realm.
        break;
      case 'number':
        if (typeof value !== 'number' || !Number.isFinite(value)) errors.push(`${key} must be a number`);
        else if (field.min !== undefined && value < field.min) errors.push(`${key} is below its minimum`);
        else if (field.max !== undefined && value > field.max) errors.push(`${key} is above its maximum`);
        else config[key] = value;
        break;
      case 'boolean':
        if (typeof value !== 'boolean') errors.push(`${key} must be a boolean`);
        else config[key] = value;
        break;
      case 'enum':
        if (typeof value !== 'string' || !field.values.includes(value)) {
          errors.push(`${key} must be one of ${field.values.join(', ')}`);
        } else config[key] = value;
        break;
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, config };
}

export function validateModuleConfig(
  manifest: ExtensionManifest,
  raw: unknown,
): { ok: true; config: Record<string, unknown> } | { ok: false; errors: string[] } {
  const schema = manifest.config?.schema;
  if (schema === undefined) return { ok: true, config: {} };
  return validateConfigValues(schema, raw);
}

/**
 * `branding` is optional, but when present it is strict: unknown fields,
 * unhashed artwork paths and non-transparent formats are manifest errors. A
 * cosmetic typo must be visible to the publisher instead of silently producing
 * a tab with a broken image.
 */
function validateBranding(
  raw: unknown,
  files: Record<string, string>,
  errors: string[],
): ExtensionBranding | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    errors.push('branding must be an object');
    return undefined;
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'tabArtwork') errors.push(`branding has unsupported field: ${key}`);
  }
  const artworkRaw = raw['tabArtwork'];
  if (artworkRaw === undefined) return {};
  if (!isRecord(artworkRaw)) {
    errors.push('branding.tabArtwork must be an object');
    return undefined;
  }
  const tabArtwork: ExtensionTabArtwork = {};
  let supplied = 0;
  for (const variant of ['default', 'light', 'dark'] as const) {
    const value = artworkRaw[variant];
    if (value === undefined) continue;
    const path = asString(value);
    if (path === null || !isSafePackagePath(path)) {
      errors.push(`branding.tabArtwork.${variant} must be a package-relative path`);
      continue;
    }
    if (!ARTWORK_EXTENSION_RE.test(path)) {
      errors.push(
        `branding.tabArtwork.${variant} must be a transparent .png, .svg or .webp`,
      );
      continue;
    }
    if (!(path in files)) {
      errors.push(`branding.tabArtwork.${variant} must be listed in integrity.files`);
      continue;
    }
    tabArtwork[variant] = path;
    supplied += 1;
  }
  for (const key of Object.keys(artworkRaw)) {
    if (key !== 'default' && key !== 'light' && key !== 'dark') {
      errors.push(`branding.tabArtwork has unsupported variant: ${key}`);
    }
  }
  if (supplied === 0 && Object.keys(artworkRaw).length === 0) {
    errors.push('branding.tabArtwork must supply at least one of default, light or dark');
  }
  return { tabArtwork };
}

const WIDGET_ID_RE = /^[a-z0-9][a-z0-9.-]{0,119}$/;
const WIDGET_CHANNEL_RE = /^[a-z0-9][a-z0-9._-]{0,119}$/;
const WIDGET_PRESENTATIONS: readonly ExtensionWidgetPresentation[] = [
  'metric',
  'status',
  'ticker',
  'sparkline',
  'counter',
];
const WIDGET_CATEGORIES: readonly ExtensionWidgetCategory[] = [
  'hardware',
  'inference',
  'market',
  'signal',
  'lattice',
  'extension',
];

/**
 * Validates optional `widgets` declarations. The widget id is namespaced under
 * the module id and every channel is bounded; the host repeats this validation
 * so a catalog and a publish request can never disagree.
 */
function validateWidgets(
  raw: unknown,
  moduleId: string,
  capabilities: ExtensionCapability[],
  errors: string[],
): ExtensionWidgetDescriptor[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    errors.push('widgets must be an array');
    return undefined;
  }
  if (raw.length > 64) {
    errors.push('widgets exceeds 64 entries');
    return undefined;
  }
  if (raw.length > 0 && !capabilities.includes('widgets.publish')) {
    errors.push('widgets require the widgets.publish capability');
    return undefined;
  }
  const out: ExtensionWidgetDescriptor[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of raw.entries()) {
    if (!isRecord(entry)) {
      errors.push(`widgets[${index}] must be an object`);
      continue;
    }
    const widgetId = asString(entry['id']) ?? '';
    if (!WIDGET_ID_RE.test(widgetId) || !widgetId.startsWith(`${moduleId}.`)) {
      errors.push(
        `widgets[${index}].id must be namespaced under ${moduleId}. (lowercase dotted id)`,
      );
      continue;
    }
    if (seen.has(widgetId)) {
      errors.push(`widgets[${index}].id is duplicated: ${widgetId}`);
      continue;
    }
    seen.add(widgetId);
    const title = (asString(entry['title']) ?? '').trim();
    if (title.length === 0 || title.length > 60) {
      errors.push(`widgets[${index}].title must be 1–60 characters`);
      continue;
    }
    const description = (asString(entry['description']) ?? '').trim();
    if (description.length > 240) {
      errors.push(`widgets[${index}].description must be at most 240 characters`);
      continue;
    }
    const category = (asString(entry['category']) ?? 'extension') as ExtensionWidgetCategory;
    if (!WIDGET_CATEGORIES.includes(category)) {
      errors.push(`widgets[${index}].category is invalid`);
      continue;
    }
    const presentationRaw = entry['presentation'];
    const presentation: ExtensionWidgetPresentation[] = [];
    if (!Array.isArray(presentationRaw) || presentationRaw.length === 0 || presentationRaw.length > 5) {
      errors.push(`widgets[${index}].presentation must be a non-empty array (max 5)`);
      continue;
    }
    for (const value of presentationRaw) {
      if (
        typeof value !== 'string' ||
        !(WIDGET_PRESENTATIONS as readonly string[]).includes(value) ||
        presentation.includes(value as ExtensionWidgetPresentation)
      ) {
        errors.push(`widgets[${index}].presentation has an invalid or duplicate value`);
      } else {
        presentation.push(value as ExtensionWidgetPresentation);
      }
    }
    const channelsRaw = entry['channels'];
    const channels: string[] = [];
    if (!Array.isArray(channelsRaw) || channelsRaw.length === 0 || channelsRaw.length > 16) {
      errors.push(`widgets[${index}].channels must be a non-empty array (max 16)`);
      continue;
    }
    for (const value of channelsRaw) {
      if (
        typeof value !== 'string' ||
        !WIDGET_CHANNEL_RE.test(value) ||
        channels.includes(value)
      ) {
        errors.push(`widgets[${index}].channels has an invalid or duplicate value`);
      } else {
        channels.push(value);
      }
    }
    const primaryChannel = (asString(entry['primaryChannel']) ?? channels[0] ?? '').trim();
    if (!channels.includes(primaryChannel)) {
      errors.push(`widgets[${index}].primaryChannel must be one of its channels`);
      continue;
    }
    const sizingRaw = isRecord(entry['sizing']) ? entry['sizing'] : {};
    const minWidth = sizingRaw['minWidth'] ?? 48;
    const preferredWidth = sizingRaw['preferredWidth'] ?? 96;
    const priority = sizingRaw['priority'] ?? 50;
    const collapsible = sizingRaw['collapsible'] ?? true;
    if (
      typeof minWidth !== 'number' ||
      !Number.isInteger(minWidth) ||
      minWidth < 24 ||
      minWidth > 320
    ) {
      errors.push(`widgets[${index}].sizing.minWidth must be 24–320`);
      continue;
    }
    if (
      typeof preferredWidth !== 'number' ||
      !Number.isInteger(preferredWidth) ||
      preferredWidth < minWidth ||
      preferredWidth > 480
    ) {
      errors.push(`widgets[${index}].sizing.preferredWidth must be minWidth–480`);
      continue;
    }
    if (typeof priority !== 'number' || !Number.isInteger(priority) || priority < 0 || priority > 100) {
      errors.push(`widgets[${index}].sizing.priority must be 0–100`);
      continue;
    }
    if (typeof collapsible !== 'boolean') {
      errors.push(`widgets[${index}].sizing.collapsible must be a boolean`);
      continue;
    }
    const actionsRaw = entry['actions'];
    const actions: ExtensionWidgetDescriptor['actions'] = [];
    if (actionsRaw !== undefined) {
      if (!Array.isArray(actionsRaw) || actionsRaw.length > 8) {
        errors.push(`widgets[${index}].actions must be an array (max 8)`);
        continue;
      }
      for (const [actionIndex, action] of actionsRaw.entries()) {
        if (!isRecord(action)) {
          errors.push(`widgets[${index}].actions[${actionIndex}] must be an object`);
          continue;
        }
        const actionId = asString(action['id']) ?? '';
        const label = (asString(action['label']) ?? '').trim();
        const kind = asString(action['kind']) ?? 'open-dashboard';
        const target = (asString(action['target']) ?? '/lattice').trim();
        if (!WIDGET_ID_RE.test(actionId)) {
          errors.push(`widgets[${index}].actions[${actionIndex}].id is invalid`);
          continue;
        }
        if (label.length === 0 || label.length > 60) {
          errors.push(`widgets[${index}].actions[${actionIndex}].label must be 1–60 characters`);
          continue;
        }
        if (kind !== 'open-dashboard' && kind !== 'open-module') {
          errors.push(`widgets[${index}].actions[${actionIndex}].kind is invalid`);
          continue;
        }
        if (target.length === 0 || target.length > 200 || /[\r\n]/.test(target)) {
          errors.push(`widgets[${index}].actions[${actionIndex}].target is invalid`);
          continue;
        }
        actions.push({
          id: actionId,
          label,
          kind,
          target,
        });
      }
    }
    out.push({
      id: widgetId,
      provider: (asString(entry['provider']) ?? moduleId).trim() || moduleId,
      title,
      description,
      category,
      presentation,
      channels,
      primaryChannel,
      sizing: { minWidth, preferredWidth, priority, collapsible },
      actions:
        actions.length > 0
          ? actions
          : [
              {
                id: 'open',
                label: 'Open NAI Lattice',
                kind: 'open-dashboard',
                target: '/lattice',
              },
            ],
    });
  }
  return out;
}

/**
 * Validates an untrusted manifest. Unknown top-level keys are ignored (forward
 * compatible); unknown capabilities are not.
 */
export function validateManifest(input: unknown): ManifestValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!isRecord(input)) return { ok: false, errors: ['manifest must be an object'], warnings };

  const schema = asString(input['schema']);
  if (schema !== MODULE_MANIFEST_SCHEMA) {
    return {
      ok: false,
      errors: [`schema must be ${MODULE_MANIFEST_SCHEMA}, got ${String(schema)}`],
      warnings,
    };
  }

  const id = asString(input['id']) ?? '';
  if (!isValidModuleId(id)) {
    errors.push('id must be a dotted lowercase module id such as nai.lusi.engine');
  }
  const name = (asString(input['name']) ?? '').trim();
  if (name.length < 2 || name.length > 80) errors.push('name must be 2–80 characters');
  const description = (asString(input['description']) ?? '').trim();
  if (description.length > 600) errors.push('description must be at most 600 characters');
  const version = asString(input['version']) ?? '';
  if (!isValidSemver(version)) errors.push('version must be semver (for example 1.2.0)');

  const vendor = input['vendor'];
  if (!isRecord(vendor)) errors.push('vendor must be an object');
  else {
    const vendorId = asString(vendor['id']) ?? '';
    const vendorName = (asString(vendor['name']) ?? '').trim();
    if (!VENDOR_RE.test(vendorId)) errors.push('vendor.id must be a lowercase slug');
    if (vendorName.length < 2) errors.push('vendor.name is required');
  }
  let publisher:
    | { vendorId: string; keyId: string; algorithm: 'ed25519' }
    | undefined;
  const publisherRaw = input['publisher'];
  if (publisherRaw !== undefined) {
    if (!isRecord(publisherRaw)) {
      errors.push('publisher must be an object');
    } else {
      const publisherVendor = asString(publisherRaw['vendorId']) ?? '';
      const publisherKey = asString(publisherRaw['keyId']) ?? '';
      const publisherAlgorithm = asString(publisherRaw['algorithm']) ?? '';
      if (!isRecord(vendor) || publisherVendor !== asString(vendor['id'])) {
        errors.push('publisher.vendorId must match vendor.id');
      }
      if (!/^[a-z0-9][a-z0-9.-]{2,80}$/.test(publisherKey)) {
        errors.push('publisher.keyId is invalid');
      }
      if (publisherAlgorithm !== 'ed25519') {
        errors.push('publisher.algorithm must be ed25519');
      }
      if (errors.length === 0) {
        publisher = {
          vendorId: publisherVendor,
          keyId: publisherKey,
          algorithm: 'ed25519',
        };
      }
    }
  }
  const product = (asString(input['product']) ?? '').trim();
  if (product.length < 2) errors.push('product is required');

  const minLatticeVersion = asString(input['minLatticeVersion']) ?? '';
  if (!isValidSemver(minLatticeVersion)) errors.push('minLatticeVersion must be semver');

  let sdk: { protocol: string; minVersion: number } | undefined;
  const sdkRaw = input['sdk'];
  if (sdkRaw !== undefined) {
    if (!isRecord(sdkRaw)) {
      errors.push('sdk must be an object');
    } else {
      const protocol = asString(sdkRaw['protocol']) ?? MODULE_SDK_PROTOCOL;
      const minVersion = sdkRaw['minVersion'];
      if (typeof minVersion !== 'number' || !Number.isInteger(minVersion) || minVersion < 0) {
        errors.push('sdk.minVersion must be a non-negative integer');
      } else {
        sdk = { protocol, minVersion };
      }
    }
  }

  const requiredHostCapabilitiesRaw = input['requiresHostCapabilities'];
  const requiresHostCapabilities: string[] = [];
  if (requiredHostCapabilitiesRaw !== undefined) {
    if (!Array.isArray(requiredHostCapabilitiesRaw)) {
      errors.push('requiresHostCapabilities must be an array');
    } else {
      for (const capability of requiredHostCapabilitiesRaw) {
        if (typeof capability !== 'string' || capability.trim().length === 0) {
          errors.push('requiresHostCapabilities entries must be non-empty strings');
        } else if (!requiresHostCapabilities.includes(capability)) {
          requiresHostCapabilities.push(capability);
        }
      }
    }
  }

  const entry = asString(input['entry']) ?? '';
  if (!isSafePackagePath(entry) || !entry.endsWith('.html')) {
    errors.push('entry must be a package-relative .html path');
  }

  const integrity = input['integrity'];
  const files: Record<string, string> = {};
  if (!isRecord(integrity)) errors.push('integrity must be an object');
  else {
    if (integrity['algorithm'] !== 'sha256') errors.push('integrity.algorithm must be "sha256"');
    const filesRaw = integrity['files'];
    if (!isRecord(filesRaw)) errors.push('integrity.files must be an object');
    else {
      const entries = Object.entries(filesRaw);
      if (entries.length === 0) errors.push('integrity.files must not be empty');
      if (entries.length > MAX_FILES) errors.push(`integrity.files exceeds ${MAX_FILES} files`);
      for (const [path, digestRaw] of entries) {
        if (!isSafePackagePath(path)) {
          errors.push(`integrity path is not package-relative: ${path}`);
          continue;
        }
        const digest = asString(digestRaw) ?? '';
        if (!SHA256_RE.test(digest)) {
          errors.push(`integrity digest for ${path} must be 64 lowercase hex characters`);
          continue;
        }
        files[path] = digest;
      }
    }
  }
  if (entry.length > 0 && !(entry in files)) {
    errors.push('entry must be listed in integrity.files');
  }

  const branding = validateBranding(input['branding'], files, errors);

  const themeContract = asString(input['themeContract']);
  if (themeContract !== MODULE_THEME_CONTRACT) {
    errors.push(`themeContract must be ${MODULE_THEME_CONTRACT}`);
  }

  const minSize = input['minSize'];
  let width = 320;
  let height = 220;
  if (!isRecord(minSize)) warnings.push('minSize is missing; 320×220 is assumed');
  else {
    const w = minSize['width'];
    const h = minSize['height'];
    if (typeof w !== 'number' || !Number.isInteger(w) || w < 160 || w > 4000) {
      errors.push('minSize.width must be an integer between 160 and 4000');
    } else width = w;
    if (typeof h !== 'number' || !Number.isInteger(h) || h < 120 || h > 4000) {
      errors.push('minSize.height must be an integer between 120 and 4000');
    } else height = h;
  }

  const capabilitiesRaw = asStringArray(input['capabilities']);
  const capabilities: ExtensionCapability[] = [];
  if (capabilitiesRaw === null) errors.push('capabilities must be a string array');
  else {
    for (const capability of capabilitiesRaw) {
      if (!(EXTENSION_CAPABILITIES as readonly string[]).includes(capability)) {
        errors.push(`unknown capability: ${capability}`);
      } else if (!capabilities.includes(capability as ExtensionCapability)) {
        capabilities.push(capability as ExtensionCapability);
      }
    }
  }

  let signal: { service: 'nai.signal'; renderer?: string } | undefined;
  const signalRaw = input['signal'];
  if (signalRaw !== undefined) {
    if (!isRecord(signalRaw)) {
      errors.push('signal must be an object');
    } else {
      for (const key of Object.keys(signalRaw)) {
        if (key !== 'service' && key !== 'renderer') {
          errors.push(`signal has unsupported field: ${key}`);
        }
      }
      const service = asString(signalRaw['service']);
      if (service !== 'nai.signal') errors.push('signal.service must be "nai.signal"');
      const rendererRaw = signalRaw['renderer'];
      let renderer: string | undefined;
      if (rendererRaw !== undefined && rendererRaw !== null) {
        if (typeof rendererRaw !== 'string' || !/^[a-z0-9-]{1,48}\/\d{1,4}$/.test(rendererRaw)) {
          errors.push('signal.renderer must look like peer-field/9');
        } else {
          renderer = rendererRaw;
        }
      }
      if (errors.length === 0) {
        signal = { service: 'nai.signal', ...(renderer !== undefined ? { renderer } : {}) };
      }
    }
  }
  const hasSignalCapability = capabilities.some((capability) => capability.startsWith('signal.'));
  if (hasSignalCapability && signal === undefined) {
    errors.push('signal capabilities require a signal block');
  }
  if (signal !== undefined && !hasSignalCapability) {
    errors.push('a signal block must be accompanied by signal capabilities');
  }
  if (capabilities.includes('signal.stream') && !capabilities.includes('signal.read')) {
    errors.push('signal.stream requires signal.read');
  }
  if (capabilities.includes('signal.render') && signal?.renderer === undefined) {
    errors.push('signal.render requires signal.renderer');
  }
  if (signal?.renderer !== undefined && !capabilities.includes('signal.render')) {
    errors.push('signal.renderer requires the signal.render capability');
  }

  const widgets = validateWidgets(input['widgets'], id, capabilities, errors);

  const fdc3Raw = input['fdc3'];
  const contexts = { publishes: [] as string[], subscribes: [] as string[] };
  const intents = { raises: [] as string[], handles: [] as string[] };
  if (!isRecord(fdc3Raw)) {
    warnings.push('fdc3 declaration is missing; no contexts or intents are available');
  } else {
    const contextRaw = isRecord(fdc3Raw['contexts']) ? fdc3Raw['contexts'] : {};
    const intentRaw = isRecord(fdc3Raw['intents']) ? fdc3Raw['intents'] : {};
    for (const key of ['publishes', 'subscribes'] as const) {
      const values = asStringArray(contextRaw[key]) ?? [];
      for (const value of values) {
        if (!CONTEXT_RE.test(value)) errors.push(`fdc3 context name is invalid: ${value}`);
        else if (!contexts[key].includes(value)) contexts[key].push(value);
      }
    }
    for (const key of ['raises', 'handles'] as const) {
      const values = asStringArray(intentRaw[key]) ?? [];
      for (const value of values) {
        if (!INTENT_RE.test(value)) errors.push(`fdc3 intent name is invalid: ${value}`);
        else if (!intents[key].includes(value)) intents[key].push(value);
      }
    }
    if ((contexts.publishes.length > 0 || contexts.subscribes.length > 0) && !capabilities.includes('fdc3.broadcast')) {
      warnings.push('fdc3 contexts declared without the fdc3.broadcast capability');
    }
    if ((intents.raises.length > 0 || intents.handles.length > 0) && !capabilities.includes('fdc3.intent')) {
      warnings.push('fdc3 intents declared without the fdc3.intent capability');
    }
  }

  const dataSourcesRaw = input['dataSources'];
  const dataSources: ExtensionDataSource[] = [];
  if (dataSourcesRaw !== undefined) {
    if (!Array.isArray(dataSourcesRaw)) errors.push('dataSources must be an array');
    else {
      for (const source of dataSourcesRaw) {
        if (!isRecord(source)) {
          errors.push('each dataSource must be an object');
          continue;
        }
        const sourceId = asString(source['id']) ?? '';
        if (!CONTEXT_RE.test(sourceId)) errors.push(`dataSource id is invalid: ${sourceId}`);
        else {
          dataSources.push({
            id: sourceId,
            required: source['required'] === true,
            ...(asString(source['detail']) !== null ? { detail: asString(source['detail']) as string } : {}),
          });
        }
      }
    }
  }

  const lifecycleRaw = input['lifecycle'];
  const activation = isRecord(lifecycleRaw) ? asString(lifecycleRaw['activation']) : null;
  if (activation !== 'lazy' && activation !== 'eager') {
    errors.push('lifecycle.activation must be "lazy" or "eager"');
  }

  // `config` is `{ schema: <object schema> }`; the schema itself carries
  // `type: "object"`, not the wrapper.
  let configSchema: ModuleConfigSchema | undefined;
  const configRaw = input['config'];
  if (configRaw !== undefined) {
    if (!isRecord(configRaw)) {
      errors.push('config must be an object');
    } else if (!isRecord(configRaw['schema'])) {
      errors.push('config.schema must be an object');
    } else {
      configSchema = validateConfigSchema(configRaw['schema'], errors);
    }
  }

  if (errors.length > 0) return { ok: false, errors, warnings };

  return {
    ok: true,
    warnings,
    manifest: {
      schema: MODULE_MANIFEST_SCHEMA,
      id,
      name,
      description,
      version,
      vendor: {
        id: (vendor as Record<string, unknown>)['id'] as string,
        name: ((vendor as Record<string, unknown>)['name'] as string).trim(),
      },
      ...(publisher !== undefined ? { publisher } : {}),
      product,
      minLatticeVersion,
      ...(sdk !== undefined ? { sdk } : {}),
      requiresHostCapabilities,
      ...(signal !== undefined ? { signal } : {}),
      entry,
      integrity: { algorithm: 'sha256', files },
      themeContract: MODULE_THEME_CONTRACT,
      ...(branding !== undefined ? { branding } : {}),
      minSize: { width, height },
      capabilities,
      fdc3: { contexts, intents },
      dataSources,
      lifecycle: { activation: activation as 'lazy' | 'eager' },
      ...(configSchema !== undefined ? { config: { schema: configSchema } } : {}),
      ...(widgets !== undefined ? { widgets } : {}),
    },
  };
}
