/**
 * Canonical Saigon design system for NAI Lattice.
 *
 * Layer 0 is the CTO-supplied primitive palette: the exact hex values are
 * immutable design assets and are never approximated. Layer 1 is the semantic
 * token set (graphite analytical canvas, Saigon accents). Layer 2 is the
 * Dockview adapter, and layer 3 is consumed by built-in panels and the
 * extension SDK theme contract.
 *
 * Everything here is plain data so it can be validated, versioned, exported and
 * re-applied to the live document without importing Vue.
 */

export const SAIGON_COLORS = {
  glacialCyan: '#CCF5FE',
  silkNeutral: '#D5D1CB',
  coralRed: '#EF5368',
  goldenSilk: '#FEEB80',
  vietnamLuxuryGold: '#EBC201',
  deepJade: '#036D59',
  jadeLight: '#95FFEB',
  turquoise: '#50D1BA',
  aoDaiViolet: '#B950C1',
  orchidSilk: '#FDB7FF',
  tangerineSilk: '#FF9263',
  burntLacquer: '#BA4008',
  deepRoseLacquer: '#7C0A41',
  roseSilk: '#FEA2D0',
  luxuryRose: '#D8448C',
} as const;

export type SaigonColorKey = keyof typeof SAIGON_COLORS;

export const SAIGON_COLOR_ORDER: readonly SaigonColorKey[] = [
  'glacialCyan',
  'silkNeutral',
  'coralRed',
  'goldenSilk',
  'vietnamLuxuryGold',
  'deepJade',
  'jadeLight',
  'turquoise',
  'aoDaiViolet',
  'orchidSilk',
  'tangerineSilk',
  'burntLacquer',
  'deepRoseLacquer',
  'roseSilk',
  'luxuryRose',
];

export const SAIGON_COLOR_LABELS: Record<SaigonColorKey, string> = {
  glacialCyan: 'Glacial cyan',
  silkNeutral: 'Silk neutral',
  coralRed: 'Coral red',
  goldenSilk: 'Golden silk',
  vietnamLuxuryGold: 'Vietnam luxury gold',
  deepJade: 'Deep jade',
  jadeLight: 'Jade light',
  turquoise: 'Saigon turquoise',
  aoDaiViolet: 'Áo dài violet',
  orchidSilk: 'Orchid silk',
  tangerineSilk: 'Tangerine silk',
  burntLacquer: 'Burnt lacquer',
  deepRoseLacquer: 'Deep rose lacquer',
  roseSilk: 'Rose silk',
  luxuryRose: 'Luxury rose',
};

/** CSS custom property name for a primitive, e.g. `--saigon-vietnam-luxury-gold`. */
export function saigonVariable(key: SaigonColorKey): string {
  return `--saigon-${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
}

/** Module identity families. Identity accents never encode health. */
export const MODULE_FAMILIES = [
  'observability',
  'host',
  'execution',
  'lusi',
  'beehive',
  'agentic',
  'financial',
  'storage',
  'error',
] as const;

export type ModuleFamily = (typeof MODULE_FAMILIES)[number];

export const MODULE_FAMILY_LABELS: Record<ModuleFamily, string> = {
  observability: 'Observability & logs',
  host: 'Host health & resources',
  execution: 'Execution intelligence',
  lusi: 'LUSI ENGINE',
  beehive: 'Beehive',
  agentic: 'Agentic Apps',
  financial: 'Financial intelligence',
  storage: 'Storage & infrastructure',
  error: 'Error intelligence',
};

export interface ModuleFamilyTheme {
  /** Active tab underline, outline and catalog accent. */
  accent: string;
  /** Restrained contextual surface (selection tints, icon plates). */
  surface: string;
}

export const DEFAULT_MODULE_FAMILIES: Record<ModuleFamily, ModuleFamilyTheme> = {
  observability: { accent: SAIGON_COLORS.glacialCyan, surface: 'rgba(204, 245, 254, 0.10)' },
  host: { accent: SAIGON_COLORS.turquoise, surface: 'rgba(80, 209, 186, 0.12)' },
  execution: { accent: SAIGON_COLORS.aoDaiViolet, surface: 'rgba(185, 80, 193, 0.12)' },
  lusi: { accent: SAIGON_COLORS.luxuryRose, surface: 'rgba(216, 68, 140, 0.12)' },
  beehive: { accent: SAIGON_COLORS.vietnamLuxuryGold, surface: 'rgba(235, 194, 1, 0.12)' },
  agentic: { accent: SAIGON_COLORS.jadeLight, surface: 'rgba(149, 255, 235, 0.10)' },
  // Financial intelligence (Markets built-ins, NAI SIGNAL extensions) uses
  // golden silk so it stays distinct from Beehive's deeper luxury gold.
  financial: { accent: SAIGON_COLORS.goldenSilk, surface: 'rgba(254, 235, 128, 0.12)' },
  storage: { accent: SAIGON_COLORS.tangerineSilk, surface: 'rgba(255, 146, 99, 0.10)' },
  error: { accent: SAIGON_COLORS.burntLacquer, surface: 'rgba(186, 64, 8, 0.14)' },
};

export interface SemanticColours {
  background: string;
  panel: string;
  panelAlt: string;
  panelRaised: string;
  foreground: string;
  muted: string;
  dim: string;
  line: string;
  lineStrong: string;
  accent: string;
  accentStrong: string;
  ok: string;
  warn: string;
  bad: string;
  focus: string;
  search: string;
  activeOutline: string;
  inactiveOutline: string;
}

/**
 * Graphite analytical canvas with Saigon foregrounds. The exact primitive
 * palette stays available; these are the semantic surfaces derived from it.
 */
export const DEFAULT_SEMANTIC: SemanticColours = {
  background: '#0a0d12',
  panel: '#11151c',
  panelAlt: '#0d1117',
  panelRaised: '#151b24',
  foreground: '#d9f6fb',
  muted: '#9aa8a8',
  dim: '#7d8b8b',
  line: '#1f2a2e',
  lineStrong: '#4f6a6b',
  accent: SAIGON_COLORS.turquoise,
  accentStrong: SAIGON_COLORS.jadeLight,
  ok: SAIGON_COLORS.jadeLight,
  warn: SAIGON_COLORS.goldenSilk,
  bad: SAIGON_COLORS.coralRed,
  focus: SAIGON_COLORS.jadeLight,
  search: SAIGON_COLORS.vietnamLuxuryGold,
  activeOutline: SAIGON_COLORS.turquoise,
  inactiveOutline: '#2a3a3c',
};

export const SEMANTIC_COLOR_ORDER: readonly (keyof SemanticColours)[] = [
  'accent',
  'accentStrong',
  'foreground',
  'muted',
  'dim',
  'background',
  'panel',
  'panelAlt',
  'panelRaised',
  'line',
  'lineStrong',
  'activeOutline',
  'inactiveOutline',
  'ok',
  'warn',
  'bad',
  'focus',
  'search',
];

export const SEMANTIC_COLOR_LABELS: Record<keyof SemanticColours, string> = {
  accent: 'Primary accent',
  accentStrong: 'Accent highlight',
  foreground: 'Primary foreground',
  muted: 'Muted text',
  dim: 'Dim text',
  background: 'Workspace background',
  panel: 'Panel background',
  panelAlt: 'Panel alternate',
  panelRaised: 'Raised surface',
  line: 'Structural hairline',
  lineStrong: 'Interactive boundary',
  activeOutline: 'Active group outline',
  inactiveOutline: 'Inactive group outline',
  ok: 'Healthy / success',
  warn: 'Warning',
  bad: 'Critical failure',
  focus: 'Keyboard focus',
  search: 'Search highlight',
};

export type Density = 'compact' | 'comfortable';
export type ActiveTabStyle = 'underline' | 'fill' | 'accent';
export type TabAnimation = 'smooth' | 'default';
export type TabIndicator = 'line' | 'fill';
export type HeaderPosition = 'top' | 'bottom' | 'left' | 'right';
export type FloatingTitlebarTone = 'panel' | 'accent';

export interface AppearanceGeometry {
  density: Density;
  gapPx: number;
  paddingPx: number;
  tabHeightPx: number;
  tabRadiusPx: number;
  groupRadiusPx: number;
  fontSizePx: number;
}

export interface AppearanceTabs {
  activeStyle: ActiveTabStyle;
  headerPosition: HeaderPosition;
  closeButtons: boolean;
  /** Structural tab dividers; group outlines are controlled separately. */
  tabDividers: boolean;
  outlineIntensity: number;
  /** Use verified vendor wordmarks in module tabs; text remains the fallback. */
  graphicalTitles: boolean;
  /** Multiplier on the wordmark height inside the existing tab height. */
  graphicalTitleScale: number;
  /** Hard cap for unusually wide wordmarks. */
  graphicalTitleMaxWidthPx: number;
  /** Gap around the wordmark inside the tab. */
  graphicalTitleGapPx: number;
}

export interface AppearanceDnd {
  tabAnimation: TabAnimation;
  tabIndicator: TabIndicator;
  overlayOpacity: number;
  ghostScale: number;
  reducedMotion: boolean;
}

export interface AppearanceFloating {
  shadowIntensity: number;
  borderWidthPx: number;
  titlebarTone: FloatingTitlebarTone;
}

export interface AppearanceSettings {
  version: 1;
  name: string;
  preset: string | null;
  palette: Record<SaigonColorKey, string>;
  semantic: SemanticColours;
  moduleFamilies: Record<ModuleFamily, ModuleFamilyTheme>;
  geometry: AppearanceGeometry;
  tabs: AppearanceTabs;
  dnd: AppearanceDnd;
  floating: AppearanceFloating;
  chartSeries: string[];
}

export const DEFAULT_GEOMETRY: AppearanceGeometry = {
  density: 'compact',
  gapPx: 3,
  paddingPx: 8,
  tabHeightPx: 32,
  tabRadiusPx: 2,
  groupRadiusPx: 4,
  fontSizePx: 12,
};

export const DEFAULT_TABS: AppearanceTabs = {
  activeStyle: 'underline',
  headerPosition: 'top',
  closeButtons: true,
  tabDividers: true,
  outlineIntensity: 0.55,
  graphicalTitles: true,
  graphicalTitleScale: 1,
  graphicalTitleMaxWidthPx: 132,
  graphicalTitleGapPx: 6,
};

export const DEFAULT_DND: AppearanceDnd = {
  tabAnimation: 'smooth',
  tabIndicator: 'line',
  overlayOpacity: 0.18,
  ghostScale: 1.02,
  reducedMotion: false,
};

export const DEFAULT_FLOATING: AppearanceFloating = {
  shadowIntensity: 0.55,
  borderWidthPx: 1,
  titlebarTone: 'panel',
};

export const DEFAULT_CHART_SERIES: readonly string[] = [
  SAIGON_COLORS.turquoise,
  SAIGON_COLORS.glacialCyan,
  SAIGON_COLORS.goldenSilk,
  SAIGON_COLORS.aoDaiViolet,
  SAIGON_COLORS.tangerineSilk,
  SAIGON_COLORS.luxuryRose,
  SAIGON_COLORS.jadeLight,
  SAIGON_COLORS.silkNeutral,
  SAIGON_COLORS.orchidSilk,
  SAIGON_COLORS.roseSilk,
];

export const DENSITY_PRESETS: Record<Density, Pick<AppearanceGeometry, 'gapPx' | 'paddingPx' | 'tabHeightPx' | 'fontSizePx'>> = {
  compact: { gapPx: 2, paddingPx: 6, tabHeightPx: 30, fontSizePx: 11.5 },
  comfortable: { gapPx: 4, paddingPx: 14, tabHeightPx: 38, fontSizePx: 13 },
};

export function defaultAppearance(): AppearanceSettings {
  return {
    version: 1,
    name: 'Saigon',
    preset: 'saigon',
    palette: { ...SAIGON_COLORS },
    semantic: { ...DEFAULT_SEMANTIC },
    moduleFamilies: cloneModuleFamilies(DEFAULT_MODULE_FAMILIES),
    geometry: { ...DEFAULT_GEOMETRY },
    tabs: { ...DEFAULT_TABS },
    dnd: { ...DEFAULT_DND },
    floating: { ...DEFAULT_FLOATING },
    chartSeries: [...DEFAULT_CHART_SERIES],
  };
}

function cloneModuleFamilies(
  source: Record<ModuleFamily, ModuleFamilyTheme>,
): Record<ModuleFamily, ModuleFamilyTheme> {
  const next = {} as Record<ModuleFamily, ModuleFamilyTheme>;
  for (const family of MODULE_FAMILIES) next[family] = { ...source[family] };
  return next;
}

/** High-contrast Saigon variant: stronger boundaries, same identity colours. */
export function highContrastAppearance(): AppearanceSettings {
  const base = defaultAppearance();
  base.name = 'Saigon high contrast';
  base.preset = 'saigon-high-contrast';
  base.semantic.lineStrong = '#6d8b8c';
  base.semantic.activeOutline = SAIGON_COLORS.jadeLight;
  base.semantic.inactiveOutline = '#3c5153';
  base.tabs.outlineIntensity = 0.9;
  base.geometry.fontSizePx = 12.5;
  return base;
}

/** Jade-forward workspace: deep jade selected surfaces, turquoise interaction. */
export function jadeAppearance(): AppearanceSettings {
  const base = defaultAppearance();
  base.name = 'Saigon deep jade';
  base.preset = 'saigon-deep-jade';
  base.semantic.accent = SAIGON_COLORS.turquoise;
  base.semantic.accentStrong = SAIGON_COLORS.jadeLight;
  base.semantic.activeOutline = SAIGON_COLORS.jadeLight;
  base.tabs.activeStyle = 'accent';
  base.moduleFamilies.beehive = { accent: SAIGON_COLORS.goldenSilk, surface: 'rgba(254, 235, 128, 0.10)' };
  return base;
}

/** Gold-forward variant; Vietnam luxury gold is the primary interaction accent. */
export function goldAppearance(): AppearanceSettings {
  const base = defaultAppearance();
  base.name = 'Saigon golden silk';
  base.preset = 'saigon-golden-silk';
  base.semantic.accent = SAIGON_COLORS.vietnamLuxuryGold;
  base.semantic.accentStrong = SAIGON_COLORS.goldenSilk;
  base.semantic.activeOutline = SAIGON_COLORS.vietnamLuxuryGold;
  base.tabs.activeStyle = 'accent';
  base.moduleFamilies.observability = {
    accent: SAIGON_COLORS.goldenSilk,
    surface: 'rgba(254, 235, 128, 0.10)',
  };
  return base;
}

export interface AppearancePreset {
  id: string;
  name: string;
  description: string;
  build: () => AppearanceSettings;
}

export const APPEARANCE_PRESETS: readonly AppearancePreset[] = [
  {
    id: 'saigon',
    name: 'Saigon',
    description: 'Canonical graphite canvas with turquoise interaction and the full Saigon identity.',
    build: defaultAppearance,
  },
  {
    id: 'saigon-deep-jade',
    name: 'Deep jade',
    description: 'Jade-forward interaction accent with the same Saigon palette.',
    build: jadeAppearance,
  },
  {
    id: 'saigon-golden-silk',
    name: 'Golden silk',
    description: 'Vietnam luxury gold as the primary interaction accent.',
    build: goldAppearance,
  },
  {
    id: 'saigon-high-contrast',
    name: 'High contrast',
    description: 'Stronger boundaries for bright rooms and accessibility reviews.',
    build: highContrastAppearance,
  },
];

export function presetById(id: string): AppearancePreset | undefined {
  return APPEARANCE_PRESETS.find((preset) => preset.id === id);
}

/** Module identity for a built-in module type. */
export function moduleFamilyForBuiltin(moduleType: string): ModuleFamily {
  if (moduleType.startsWith('markets-') || moduleType.startsWith('signal-')) return 'financial';
  switch (moduleType) {
    case 'host':
    case 'health':
      return 'host';
    case 'traces':
    case 'execution-chain':
    case 'topology':
      return 'execution';
    case 'storage':
    case 'components':
      return 'storage';
    case 'errors':
      return 'error';
    case 'log-tail':
    case 'overview':
    case 'discover':
    default:
      return 'observability';
  }
}

/** Module identity for an independently installed extension package. */
export function moduleFamilyForExtension(extensionId: string, product?: string): ModuleFamily {
  const haystack = `${extensionId} ${product ?? ''}`.toLowerCase();
  if (haystack.includes('lusi')) return 'lusi';
  if (haystack.includes('beehive') || haystack.includes('compute')) return 'beehive';
  if (
    haystack.includes('signal') ||
    haystack.includes('market') ||
    haystack.includes('financ') ||
    haystack.includes('trading') ||
    haystack.includes('portfolio')
  ) {
    return 'financial';
  }
  if (haystack.includes('agent') || haystack.includes('app')) return 'agentic';
  return 'execution';
}

export const CHART_SERIES_VARIABLES = Array.from({ length: 10 }, (_, index) => `--nai-chart-${index + 1}`);

export function hexToRgba(hex: string, alpha: number): string {
  const parsed = parseHex(hex);
  if (parsed === null) return `rgba(80, 209, 186, ${clamp01(alpha)})`;
  return `rgba(${parsed.r}, ${parsed.g}, ${parsed.b}, ${clamp01(alpha)})`;
}

export function parseHex(value: string): { r: number; g: number; b: number } | null {
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value.trim());
  if (match === null) return null;
  const raw = match[1];
  if (raw === undefined) return null;
  const full =
    raw.length === 3
      ? raw
          .split('')
          .map((part) => `${part}${part}`)
          .join('')
      : raw;
  const number = Number.parseInt(full, 16);
  return {
    r: (number >> 16) & 0xff,
    g: (number >> 8) & 0xff,
    b: number & 0xff,
  };
}

export function isHexColour(value: unknown): value is string {
  return typeof value === 'string' && parseHex(value) !== null;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function readString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback;
}

function readHex(value: unknown, fallback: string): string {
  return isHexColour(value) ? value.toUpperCase() : fallback;
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function readEnum<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

/**
 * Merge any stored or imported appearance into the current schema. Unknown
 * keys are dropped, missing keys inherit the canonical Saigon default, and
 * every colour is validated before it can reach the live document.
 */
export function normalizeAppearance(input: unknown): AppearanceSettings {
  const base = defaultAppearance();
  const raw = readRecord(input);
  if (raw === null) return base;

  base.name = readString(raw['name'], base.name);
  base.preset = typeof raw['preset'] === 'string' ? raw['preset'] : null;

  const palette = readRecord(raw['palette']);
  if (palette !== null) {
    for (const key of SAIGON_COLOR_ORDER) {
      base.palette[key] = readHex(palette[key], base.palette[key]);
    }
  }

  const semantic = readRecord(raw['semantic']);
  if (semantic !== null) {
    for (const key of SEMANTIC_COLOR_ORDER) {
      base.semantic[key] = readHex(semantic[key], base.semantic[key]);
    }
  }

  const families = readRecord(raw['moduleFamilies']);
  if (families !== null) {
    for (const family of MODULE_FAMILIES) {
      const entry = readRecord(families[family]);
      if (entry === null) continue;
      base.moduleFamilies[family] = {
        accent: readHex(entry['accent'], base.moduleFamilies[family].accent),
        // Surfaces may be an rgba() tint, not only a hex colour.
        surface:
          typeof entry['surface'] === 'string' && entry['surface'].trim().length > 0
            ? entry['surface'].trim()
            : base.moduleFamilies[family].surface,
      };
    }
  }

  const geometry = readRecord(raw['geometry']);
  if (geometry !== null) {
    base.geometry = {
      density: readEnum(geometry['density'], ['compact', 'comfortable'] as const, base.geometry.density),
      gapPx: clampNumber(geometry['gapPx'], base.geometry.gapPx, 0, 24),
      paddingPx: clampNumber(geometry['paddingPx'], base.geometry.paddingPx, 0, 40),
      tabHeightPx: clampNumber(geometry['tabHeightPx'], base.geometry.tabHeightPx, 24, 64),
      tabRadiusPx: clampNumber(geometry['tabRadiusPx'], base.geometry.tabRadiusPx, 0, 18),
      groupRadiusPx: clampNumber(geometry['groupRadiusPx'], base.geometry.groupRadiusPx, 0, 24),
      fontSizePx: clampNumber(geometry['fontSizePx'], base.geometry.fontSizePx, 10, 18),
    };
  }

  const tabs = readRecord(raw['tabs']);
  if (tabs !== null) {
    base.tabs = {
      activeStyle: readEnum(tabs['activeStyle'], ['underline', 'fill', 'accent'] as const, base.tabs.activeStyle),
      headerPosition: readEnum(
        tabs['headerPosition'],
        ['top', 'bottom', 'left', 'right'] as const,
        base.tabs.headerPosition,
      ),
      closeButtons: readBoolean(tabs['closeButtons'], base.tabs.closeButtons),
      tabDividers: readBoolean(tabs['tabDividers'], base.tabs.tabDividers),
      outlineIntensity: clampNumber(tabs['outlineIntensity'], base.tabs.outlineIntensity, 0, 1),
      graphicalTitles: readBoolean(tabs['graphicalTitles'], base.tabs.graphicalTitles),
      graphicalTitleScale: clampNumber(
        tabs['graphicalTitleScale'],
        base.tabs.graphicalTitleScale,
        0.5,
        1.2,
      ),
      graphicalTitleMaxWidthPx: clampNumber(
        tabs['graphicalTitleMaxWidthPx'],
        base.tabs.graphicalTitleMaxWidthPx,
        40,
        220,
      ),
      graphicalTitleGapPx: clampNumber(
        tabs['graphicalTitleGapPx'],
        base.tabs.graphicalTitleGapPx,
        0,
        14,
      ),
    };
  }

  const dnd = readRecord(raw['dnd']);
  if (dnd !== null) {
    base.dnd = {
      tabAnimation: readEnum(dnd['tabAnimation'], ['smooth', 'default'] as const, base.dnd.tabAnimation),
      tabIndicator: readEnum(dnd['tabIndicator'], ['line', 'fill'] as const, base.dnd.tabIndicator),
      overlayOpacity: clampNumber(dnd['overlayOpacity'], base.dnd.overlayOpacity, 0.02, 0.6),
      ghostScale: clampNumber(dnd['ghostScale'], base.dnd.ghostScale, 0.8, 1.2),
      reducedMotion: readBoolean(dnd['reducedMotion'], base.dnd.reducedMotion),
    };
  }

  const floating = readRecord(raw['floating']);
  if (floating !== null) {
    base.floating = {
      shadowIntensity: clampNumber(floating['shadowIntensity'], base.floating.shadowIntensity, 0, 1),
      borderWidthPx: clampNumber(floating['borderWidthPx'], base.floating.borderWidthPx, 0, 5),
      titlebarTone: readEnum(
        floating['titlebarTone'],
        ['panel', 'accent'] as const,
        base.floating.titlebarTone,
      ),
    };
  }

  if (Array.isArray(raw['chartSeries'])) {
    const series = raw['chartSeries']
      .filter((entry): entry is string => isHexColour(entry))
      .slice(0, 16)
      .map((entry) => entry.toUpperCase());
    if (series.length >= 3) base.chartSeries = series;
  }

  return base;
}

/**
 * Complete set of CSS variables for the live document. The semantic layer is
 * resolved here, so components and the extension SDK consume stable token
 * names rather than individual palette entries.
 */
export function appearanceCssVariables(settings: AppearanceSettings): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const key of SAIGON_COLOR_ORDER) {
    vars[saigonVariable(key)] = settings.palette[key];
  }

  const s = settings.semantic;
  const g = settings.geometry;
  vars['--nai-bg'] = s.background;
  vars['--nai-panel'] = s.panel;
  vars['--nai-panel-2'] = s.panelAlt;
  vars['--nai-panel-3'] = s.panelRaised;
  vars['--nai-fg'] = s.foreground;
  vars['--nai-muted'] = s.muted;
  vars['--nai-dim'] = s.dim;
  vars['--nai-accent'] = s.accent;
  vars['--nai-accent-strong'] = s.accentStrong;
  vars['--nai-ok'] = s.ok;
  vars['--nai-warn'] = s.warn;
  vars['--nai-bad'] = s.bad;
  vars['--nai-search'] = s.search;
  vars['--nai-line'] = s.line;
  vars['--nai-line-strong'] = s.lineStrong;
  vars['--nai-active-outline'] = s.activeOutline;
  vars['--nai-inactive-outline'] = s.inactiveOutline;
  vars['--nai-focus'] = s.focus;
  vars['--nai-selection-outline'] = s.activeOutline;

  vars['--nai-hover'] = hexToRgba(s.accent, 0.08);
  vars['--nai-selected'] = hexToRgba(s.accent, 0.16);
  vars['--nai-active-group-tint'] = hexToRgba(s.activeOutline, 0.06);
  vars['--nai-inactive-group-tint'] = hexToRgba(s.inactiveOutline, 0.05);
  vars['--nai-shadow'] = `0 ${Math.round(10 + 16 * settings.floating.shadowIntensity)}px ${Math.round(
    28 + 32 * settings.floating.shadowIntensity,
  )}px rgba(0, 0, 0, ${(0.35 + 0.4 * settings.floating.shadowIntensity).toFixed(2)})`;
  vars['--nai-kpi-border'] = hexToRgba(s.accent, 0.34);
  vars['--nai-kpi-bg-end'] = '#0a1514';
  vars['--nai-row-line'] = '#16211f';
  vars['--nai-warn-bg'] = '#1a170d';
  vars['--nai-accent-bg'] = '#0a1a17';
  vars['--nai-bar-track'] = '#182322';
  vars['--nai-bar-start'] = SAIGON_COLORS.deepJade;
  vars['--nai-fg-soft'] = '#a9c9c5';
  vars['--nai-scrollbar-thumb'] = s.lineStrong;
  vars['--nai-header-bg'] = `linear-gradient(180deg, ${s.panelRaised} 0%, ${s.panelAlt} 100%)`;
  vars['--nai-accent-glow'] = `0 0 16px ${hexToRgba(s.accent, 0.34)}`;

  vars['--nai-font-size'] = `${g.fontSizePx}px`;
  vars['--nai-font-size-sm'] = `${Math.max(10, g.fontSizePx - 1)}px`;
  vars['--nai-font-size-xs'] = `${Math.max(9, g.fontSizePx - 2)}px`;
  vars['--nai-tab-height'] = `${g.tabHeightPx}px`;
  vars['--nai-tab-artwork-scale'] = String(settings.tabs.graphicalTitleScale);
  vars['--nai-tab-artwork-max-width'] = `${settings.tabs.graphicalTitleMaxWidthPx}px`;
  vars['--nai-tab-artwork-gap'] = `${settings.tabs.graphicalTitleGapPx}px`;
  vars['--nai-tab-radius'] = `${g.tabRadiusPx}px`;
  vars['--nai-group-radius'] = `${g.groupRadiusPx}px`;
  vars['--nai-workspace-padding'] = `${g.paddingPx}px`;
  vars['--nai-group-gap'] = `${g.gapPx}px`;
  vars['--nai-outline-alpha'] = settings.tabs.outlineIntensity.toFixed(2);
  vars['--nai-drag-overlay'] = hexToRgba(s.accent, settings.dnd.overlayOpacity);
  vars['--nai-drag-ghost-scale'] = settings.dnd.ghostScale.toFixed(2);

  for (const family of MODULE_FAMILIES) {
    vars[`--nai-module-${family}`] = settings.moduleFamilies[family].accent;
    vars[`--nai-module-${family}-surface`] = settings.moduleFamilies[family].surface;
  }

  settings.chartSeries.forEach((colour, index) => {
    vars[`--nai-chart-${index + 1}`] = colour;
  });

  return vars;
}

/** Dockview theme adapter derived from the same appearance settings. */
export function dockviewTheme(settings: AppearanceSettings, reducedMotion = false): {
  name: string;
  className: string;
  colorScheme: 'dark';
  gap: number;
  tabAnimation: TabAnimation;
  dndTabIndicator: TabIndicator;
  dndOverlayBorder: string;
  dndPanelOverlay: 'group';
} {
  const motionReduced = reducedMotion || settings.dnd.reducedMotion;
  return {
    name: 'saigon',
    className: 'dockview-theme-saigon',
    colorScheme: 'dark',
    gap: settings.geometry.gapPx,
    tabAnimation: motionReduced ? 'default' : settings.dnd.tabAnimation,
    dndTabIndicator: settings.dnd.tabIndicator,
    dndOverlayBorder: `1px solid ${settings.semantic.accent}`,
    dndPanelOverlay: 'group',
  };
}

/** Copy-safe theme JSON for the studio / external consumers. */
export function appearanceExport(settings: AppearanceSettings): string {
  return JSON.stringify(
    {
      kind: 'nai.lattice.appearance',
      version: 1,
      exportedAt: new Date().toISOString(),
      settings,
    },
    null,
    2,
  );
}
