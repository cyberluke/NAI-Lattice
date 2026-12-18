/**
 * Canonical built-in module specification — NAI Lattice owns the module type,
 * manifest and toolbar/ticker contract. Product shells (NAI OS) are renderers:
 * they consume the host catalog and must not redeclare Lattice module specs.
 *
 * SOLID shape:
 * - SRP: this file only defines/validates the declarative contract.
 * - OCP: a new module is a manifest entry; no toolbar switch is edited.
 * - LSP: built-in manifests and extension manifests satisfy one descriptor.
 * - ISP: identity, implementation and toolbar are independent optional blocks.
 * - DIP: the host orchestrator consumes ticker specs, not concrete modules.
 */

export const BUILTIN_MODULE_SCHEMA = 'nai.lattice.module.v1' as const;

/** Stable module type ids. Order is part of the persisted workspace contract. */
export const MODULE_TYPES = [
  'log-tail',
  'traces',
  'components',
  'health',
  'storage',
  'overview',
  'errors',
  'discover',
  'host',
  'resources',
  'lusi-aiops',
  'widgets',
  'topology',
  'execution-chain',
  'interop-directory',
  'interop-inspector',
  'remote-app',
  'fdc3-app',
  'markets-watchlist',
  'markets-chart',
  'markets-company',
  'markets-news',
  'markets-research',
] as const;

export type ModuleType = (typeof MODULE_TYPES)[number];

export const MODULE_TOOLBAR_CATEGORIES = [
  'hardware',
  'inference',
  'market',
  'signal',
  'lattice',
  'extension',
] as const;

export const MODULE_TOOLBAR_PRESENTATIONS = [
  'metric',
  'status',
  'ticker',
  'sparkline',
  'counter',
] as const;

export type ModuleToolbarCategory = (typeof MODULE_TOOLBAR_CATEGORIES)[number];
export type ModuleToolbarPresentation = (typeof MODULE_TOOLBAR_PRESENTATIONS)[number];

/**
 * Declarative, read-only feed for a module ticker. It names a bounded source
 * and a template; it never contains a URL, token, shell command or mutation.
 */
export type ModuleTickerSource =
  | 'summary'
  | 'storage'
  | 'logs'
  | 'traces'
  | 'host-metrics'
  | 'signal'
  | 'markets'
  | 'aiops'
  | 'extension';

export interface ModuleTickerSpec {
  source: ModuleTickerSource;
  /** Bounded path below the source payload (e.g. `quotes`, `hits`). */
  select: string;
  /** Fields available to the template, in display order. */
  fields: string[];
  /** `{field}` placeholders only; no expressions or script. */
  template: string;
  maxItems: number;
  maxChars: number;
  /** Minimum 1 s; the global orchestrator may still coalesce slow sources. */
  refreshMs: number;
  /** After this age the value is `stale`, never a fabricated fresh value. */
  staleAfterMs: number;
}

export interface ModuleToolbarAction {
  id: string;
  label: string;
  kind: 'open-dashboard' | 'open-module';
  target: string;
}

export interface ModuleToolbarWidget {
  /** Namespaced under the module id; unique across the catalog. */
  id: string;
  title: string;
  description: string;
  category: ModuleToolbarCategory;
  presentation: ModuleToolbarPresentation[];
  /** Typed value ids the module/publisher produces. */
  channels: string[];
  primaryChannel: string;
  sizing: {
    minWidth: number;
    preferredWidth: number;
    priority: number;
    collapsible: boolean;
  };
  actions: ModuleToolbarAction[];
  /** Optional declarative ticker feed for this widget. */
  ticker?: ModuleTickerSpec;
}

export interface ModuleToolbarSpec {
  widgets: ModuleToolbarWidget[];
}

export interface BuiltinModuleManifest {
  schema: typeof BUILTIN_MODULE_SCHEMA;
  moduleType: ModuleType;
  id: string;
  name: string;
  description: string;
  vendor: { id: string; name: string };
  /** Optional toolbar projection; absent means the module has no chip. */
  toolbar?: ModuleToolbarSpec;
}

const WIDGET_ID_RE = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;
const CHANNEL_RE = /^[a-z0-9][a-z0-9._-]*$/;
/** Data fields may be camelCase (`traceId`, `changePct`) unlike widget ids. */
const TICKER_FIELD_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const TICKER_PATH_RE = /^[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function integer(value: unknown, min: number, max: number): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
    ? value
    : null;
}

function validateTicker(raw: unknown, errors: string[], at: string): ModuleTickerSpec | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    errors.push(`${at}.ticker must be an object`);
    return undefined;
  }
  const source = text(raw['source']);
  const sources: readonly string[] = [
    'summary',
    'storage',
    'logs',
    'traces',
    'host-metrics',
    'signal',
    'markets',
    'aiops',
    'extension',
  ];
  if (source === null || !sources.includes(source)) {
    errors.push(`${at}.ticker.source is invalid`);
    return undefined;
  }
  const select = (text(raw['select']) ?? '').trim();
  if (!TICKER_PATH_RE.test(select)) {
    errors.push(`${at}.ticker.select must be a dotted lowercase path`);
  }
  const fieldsRaw = raw['fields'];
  const fields: string[] = [];
  if (!Array.isArray(fieldsRaw) || fieldsRaw.length === 0 || fieldsRaw.length > 8) {
    errors.push(`${at}.ticker.fields must be a non-empty array (max 8)`);
  } else {
    for (const field of fieldsRaw) {
      if (typeof field !== 'string' || !TICKER_FIELD_RE.test(field) || fields.includes(field)) {
        errors.push(`${at}.ticker.fields has an invalid or duplicate field`);
      } else {
        fields.push(field);
      }
    }
  }
  const template = (text(raw['template']) ?? '').trim();
  if (template.length === 0 || template.length > 240) {
    errors.push(`${at}.ticker.template must be 1–240 characters`);
  } else {
    for (const match of template.matchAll(/\{([a-zA-Z0-9._-]+)\}/g)) {
      const field = match[1];
      if (field !== undefined && !fields.includes(field)) {
        errors.push(`${at}.ticker.template uses unknown field {${field}}`);
      }
    }
  }
  const maxItems = integer(raw['maxItems'], 1, 24);
  const maxChars = integer(raw['maxChars'], 40, 320);
  const refreshMs = integer(raw['refreshMs'], 1_000, 60_000);
  const staleAfterMs = integer(raw['staleAfterMs'], 1_000, 300_000);
  if (maxItems === null) errors.push(`${at}.ticker.maxItems must be 1–24`);
  if (maxChars === null) errors.push(`${at}.ticker.maxChars must be 40–320`);
  if (refreshMs === null) errors.push(`${at}.ticker.refreshMs must be 1000–60000`);
  if (staleAfterMs === null) errors.push(`${at}.ticker.staleAfterMs must be 1000–300000`);
  if (refreshMs !== null && staleAfterMs !== null && staleAfterMs < refreshMs) {
    errors.push(`${at}.ticker.staleAfterMs must be >= refreshMs`);
  }
  if (
    source === null ||
    !sources.includes(source) ||
    !TICKER_PATH_RE.test(select) ||
    fields.length === 0 ||
    maxItems === null ||
    maxChars === null ||
    refreshMs === null ||
    staleAfterMs === null
  ) {
    return undefined;
  }
  return {
    source: source as ModuleTickerSource,
    select,
    fields,
    template,
    maxItems,
    maxChars,
    refreshMs,
    staleAfterMs,
  };
}

function validateWidget(
  raw: unknown,
  moduleId: string,
  errors: string[],
  at: string,
): ModuleToolbarWidget | undefined {
  if (!isRecord(raw)) {
    errors.push(`${at} must be an object`);
    return undefined;
  }
  const id = (text(raw['id']) ?? '').trim();
  if (!WIDGET_ID_RE.test(id) || !id.startsWith(`${moduleId}.`)) {
    errors.push(`${at}.id must be namespaced under ${moduleId}.`);
    return undefined;
  }
  const title = (text(raw['title']) ?? '').trim();
  const description = (text(raw['description']) ?? '').trim();
  if (title.length === 0 || title.length > 60) errors.push(`${at}.title must be 1–60 characters`);
  if (description.length > 240) errors.push(`${at}.description must be at most 240 characters`);
  const category = text(raw['category']) ?? 'extension';
  if (!(MODULE_TOOLBAR_CATEGORIES as readonly string[]).includes(category)) {
    errors.push(`${at}.category is invalid`);
  }
  const presentationRaw = raw['presentation'];
  const presentation: ModuleToolbarPresentation[] = [];
  if (!Array.isArray(presentationRaw) || presentationRaw.length === 0 || presentationRaw.length > 5) {
    errors.push(`${at}.presentation must be a non-empty array (max 5)`);
  } else {
    for (const value of presentationRaw) {
      if (
        typeof value !== 'string' ||
        !(MODULE_TOOLBAR_PRESENTATIONS as readonly string[]).includes(value) ||
        presentation.includes(value as ModuleToolbarPresentation)
      ) {
        errors.push(`${at}.presentation has an invalid or duplicate value`);
      } else {
        presentation.push(value as ModuleToolbarPresentation);
      }
    }
  }
  const channelsRaw = raw['channels'];
  const channels: string[] = [];
  if (!Array.isArray(channelsRaw) || channelsRaw.length === 0 || channelsRaw.length > 16) {
    errors.push(`${at}.channels must be a non-empty array (max 16)`);
  } else {
    for (const channel of channelsRaw) {
      if (
        typeof channel !== 'string' ||
        !CHANNEL_RE.test(channel) ||
        channels.includes(channel)
      ) {
        errors.push(`${at}.channels has an invalid or duplicate value`);
      } else {
        channels.push(channel);
      }
    }
  }
  const primaryChannel = (text(raw['primaryChannel']) ?? channels[0] ?? '').trim();
  if (!channels.includes(primaryChannel)) {
    errors.push(`${at}.primaryChannel must be one of its channels`);
  }
  const sizingRaw = isRecord(raw['sizing']) ? raw['sizing'] : {};
  const minWidth = integer(sizingRaw['minWidth'] ?? 48, 24, 320);
  const preferredWidth = integer(sizingRaw['preferredWidth'] ?? 96, 24, 480);
  const priority = integer(sizingRaw['priority'] ?? 50, 0, 100);
  const collapsible = sizingRaw['collapsible'] ?? true;
  if (minWidth === null) errors.push(`${at}.sizing.minWidth must be 24–320`);
  if (preferredWidth === null) errors.push(`${at}.sizing.preferredWidth must be 24–480`);
  if (minWidth !== null && preferredWidth !== null && preferredWidth < minWidth) {
    errors.push(`${at}.sizing.preferredWidth must be >= minWidth`);
  }
  if (priority === null) errors.push(`${at}.sizing.priority must be 0–100`);
  if (typeof collapsible !== 'boolean') errors.push(`${at}.sizing.collapsible must be boolean`);

  const actionsRaw = raw['actions'];
  const actions: ModuleToolbarAction[] = [];
  if (actionsRaw !== undefined) {
    if (!Array.isArray(actionsRaw) || actionsRaw.length > 8) {
      errors.push(`${at}.actions must be an array (max 8)`);
    } else {
      for (const [index, entry] of actionsRaw.entries()) {
        if (!isRecord(entry)) {
          errors.push(`${at}.actions[${index}] must be an object`);
          continue;
        }
        const actionId = (text(entry['id']) ?? '').trim();
        const label = (text(entry['label']) ?? '').trim();
        const kind = text(entry['kind']) ?? 'open-module';
        const target = (text(entry['target']) ?? '').trim();
        if (!WIDGET_ID_RE.test(actionId)) errors.push(`${at}.actions[${index}].id is invalid`);
        if (label.length === 0 || label.length > 60) {
          errors.push(`${at}.actions[${index}].label must be 1–60 characters`);
        }
        if (kind !== 'open-dashboard' && kind !== 'open-module') {
          errors.push(`${at}.actions[${index}].kind is invalid`);
        }
        if (target.length === 0 || target.length > 200 || /[\r\n]/.test(target)) {
          errors.push(`${at}.actions[${index}].target is invalid`);
        }
        actions.push({
          id: actionId,
          label,
          kind: kind as ModuleToolbarAction['kind'],
          target,
        });
      }
    }
  }
  const ticker = validateTicker(raw['ticker'], errors, at);

  if (
    title.length === 0 ||
    title.length > 60 ||
    !(MODULE_TOOLBAR_CATEGORIES as readonly string[]).includes(category) ||
    presentation.length === 0 ||
    channels.length === 0 ||
    !channels.includes(primaryChannel) ||
    minWidth === null ||
    preferredWidth === null ||
    priority === null ||
    typeof collapsible !== 'boolean'
  ) {
    return undefined;
  }
  return {
    id,
    title,
    description,
    category: category as ModuleToolbarCategory,
    presentation,
    channels,
    primaryChannel,
    sizing: { minWidth, preferredWidth, priority, collapsible },
    actions,
    ...(ticker !== undefined ? { ticker } : {}),
  };
}

/** Validate an untrusted built-in manifest array. Unknown keys are ignored. */
export function validateBuiltinManifests(
  raw: unknown,
): { ok: true; modules: BuiltinModuleManifest[] } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!isRecord(raw)) return { ok: false, errors: ['module manifest file must be an object'] };
  if (raw['schema'] !== BUILTIN_MODULE_SCHEMA) {
    return { ok: false, errors: [`schema must be ${BUILTIN_MODULE_SCHEMA}`] };
  }
  const modulesRaw = raw['modules'];
  if (!Array.isArray(modulesRaw) || modulesRaw.length === 0) {
    return { ok: false, errors: ['modules must be a non-empty array'] };
  }
  if (modulesRaw.length > MODULE_TYPES.length) {
    return { ok: false, errors: ['modules exceeds the known module type count'] };
  }
  const seenTypes = new Set<string>();
  const seenIds = new Set<string>();
  const seenWidgets = new Set<string>();
  const modules: BuiltinModuleManifest[] = [];
  for (const [index, entry] of modulesRaw.entries()) {
    if (!isRecord(entry)) {
      errors.push(`modules[${index}] must be an object`);
      continue;
    }
    const moduleType = text(entry['moduleType']) ?? '';
    if (!(MODULE_TYPES as readonly string[]).includes(moduleType)) {
      errors.push(`modules[${index}].moduleType is unknown: ${moduleType}`);
      continue;
    }
    if (seenTypes.has(moduleType)) {
      errors.push(`modules[${index}].moduleType is duplicated: ${moduleType}`);
      continue;
    }
    seenTypes.add(moduleType);
    const id = (text(entry['id']) ?? '').trim();
    if (!WIDGET_ID_RE.test(id) || seenIds.has(id)) {
      errors.push(`modules[${index}].id is invalid or duplicated: ${id}`);
      continue;
    }
    seenIds.add(id);
    const name = (text(entry['name']) ?? '').trim();
    const description = (text(entry['description']) ?? '').trim();
    if (name.length < 2 || name.length > 80) errors.push(`modules[${index}].name must be 2–80 characters`);
    if (description.length > 600) errors.push(`modules[${index}].description must be at most 600 characters`);
    const vendorRaw = isRecord(entry['vendor']) ? entry['vendor'] : {};
    const vendorId = (text(vendorRaw['id']) ?? '').trim();
    const vendorName = (text(vendorRaw['name']) ?? '').trim();
    if (vendorId.length === 0 || vendorName.length === 0) {
      errors.push(`modules[${index}].vendor.id and .name are required`);
    }
    const toolbarRaw = entry['toolbar'];
    let toolbar: ModuleToolbarSpec | undefined;
    if (toolbarRaw !== undefined) {
      if (!isRecord(toolbarRaw) || !Array.isArray(toolbarRaw['widgets'])) {
        errors.push(`modules[${index}].toolbar.widgets must be an array`);
      } else if (toolbarRaw['widgets'].length > 4) {
        errors.push(`modules[${index}].toolbar.widgets exceeds 4 entries`);
      } else {
        const widgets: ModuleToolbarWidget[] = [];
        for (const [widgetIndex, widgetRaw] of toolbarRaw['widgets'].entries()) {
          const widget = validateWidget(
            widgetRaw,
            id,
            errors,
            `modules[${index}].toolbar.widgets[${widgetIndex}]`,
          );
          if (widget === undefined) continue;
          if (seenWidgets.has(widget.id)) {
            errors.push(`module widget id is duplicated: ${widget.id}`);
            continue;
          }
          seenWidgets.add(widget.id);
          widgets.push(widget);
        }
        if (widgets.length !== toolbarRaw['widgets'].length) {
          // A partial toolbar is worse than none: reject the module manifest.
          toolbar = undefined;
        } else {
          toolbar = { widgets };
        }
      }
    }
    if (name.length < 2 || name.length > 80 || vendorId.length === 0 || vendorName.length === 0) {
      continue;
    }
    modules.push({
      schema: BUILTIN_MODULE_SCHEMA,
      moduleType: moduleType as ModuleType,
      id,
      name,
      description,
      vendor: { id: vendorId, name: vendorName },
      ...(toolbar !== undefined ? { toolbar } : {}),
    });
  }
  if (seenTypes.size !== MODULE_TYPES.length) {
    const missing = MODULE_TYPES.filter((type) => !seenTypes.has(type));
    errors.push(`module manifests missing: ${missing.join(', ')}`);
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, modules };
}
