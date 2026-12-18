import { afterEach, describe, expect, it } from 'vitest';
import {
  APPEARANCE_STORAGE_KEY,
  AppearanceController,
  appearanceController,
  decodeAppearanceDocument,
  decodeImportedAppearance,
  type StorageLike,
} from '../src/theme/appearance';
import {
  APPEARANCE_PRESETS,
  DEFAULT_CHART_SERIES,
  SAIGON_COLORS,
  appearanceCssVariables,
  defaultAppearance,
  dockviewTheme,
  moduleFamilyForBuiltin,
  moduleFamilyForExtension,
  normalizeAppearance,
} from '../src/theme/saigon';

class MemoryStorage implements StorageLike {
  private values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }

  has(key: string): boolean {
    return this.values.has(key);
  }
}

afterEach(() => {
  document.documentElement.removeAttribute('data-nai-theme');
  document.documentElement.removeAttribute('data-nai-close-buttons');
  document.documentElement.removeAttribute('data-nai-motion');
});

describe('Saigon design tokens', () => {
  it('keeps the fifteen CTO-supplied primitives byte-exact', () => {
    expect(SAIGON_COLORS.vietnamLuxuryGold).toBe('#EBC201');
    expect(SAIGON_COLORS.turquoise).toBe('#50D1BA');
    expect(SAIGON_COLORS.deepJade).toBe('#036D59');
    expect(SAIGON_COLORS.coralRed).toBe('#EF5368');
    expect(Object.keys(SAIGON_COLORS)).toHaveLength(15);
  });

  it('defaults to Saigon and exposes every primitive as a semantic CSS variable', () => {
    const settings = defaultAppearance();
    expect(settings.preset).toBe('saigon');
    const vars = appearanceCssVariables(settings);
    expect(vars['--saigon-vietnam-luxury-gold']).toBe('#EBC201');
    expect(vars['--nai-accent']).toBe('#50D1BA');
    expect(vars['--nai-bad']).toBe('#EF5368');
    expect(vars['--nai-module-hive']).toBe('#EBC201');
    expect(vars['--nai-module-financial']).toBe('#FEEB80');
    expect(vars['--nai-chart-1']).toBe(DEFAULT_CHART_SERIES[0]);
    expect(vars['--nai-group-gap']).toBe('3px');
    expect(vars['--nai-tab-height']).toBe('42px');
  });

  it('builds the Dockview 8.9.1 theme adapter and honours reduced motion', () => {
    const settings = defaultAppearance();
    const theme = dockviewTheme(settings);
    expect(theme.name).toBe('saigon');
    expect(theme.className).toBe('dockview-theme-saigon');
    expect(theme.gap).toBe(3);
    expect(theme.tabAnimation).toBe('smooth');
    expect(theme.dndTabIndicator).toBe('line');
    expect(dockviewTheme(settings, true).tabAnimation).toBe('default');
  });

  it('maps built-in and extension modules to distinct identity families', () => {
    expect(moduleFamilyForBuiltin('log-tail')).toBe('observability');
    expect(moduleFamilyForBuiltin('host')).toBe('host');
    expect(moduleFamilyForBuiltin('lusi-aiops')).toBe('lusi');
    expect(moduleFamilyForBuiltin('execution-chain')).toBe('execution');
    expect(moduleFamilyForBuiltin('markets-chart')).toBe('financial');
    expect(moduleFamilyForBuiltin('markets-news')).toBe('financial');
    expect(moduleFamilyForExtension('nai.lusi.engine')).toBe('lusi');
    expect(moduleFamilyForExtension('nai.cyberlukes-beehive.runtime')).toBe('hive');
    expect(moduleFamilyForExtension('nai.signal.newswire')).toBe('financial');
    expect(moduleFamilyForExtension('vendor.market-data')).toBe('financial');
    expect(moduleFamilyForExtension('vendor.unknown')).toBe('execution');
  });

  it('rejects out-of-range and non-color values while migrating known keys', () => {
    const normalized = normalizeAppearance({
      name: 'Mine',
      palette: { vietnamLuxuryGold: 'mustard', turquoise: '#123456' },
      semantic: { accent: 'red' },
      geometry: { gapPx: 999, fontSizePx: 99 },
      tabs: { headerPosition: 'diagonal', closeButtons: false },
      dnd: { overlayOpacity: 9, tabIndicator: 'sparkles' },
      chartSeries: ['#ffffff'],
    });
    expect(normalized.name).toBe('Mine');
    expect(normalized.palette.vietnamLuxuryGold).toBe('#EBC201');
    expect(normalized.palette.turquoise).toBe('#123456');
    expect(normalized.semantic.accent).toBe('#50D1BA');
    expect(normalized.geometry.gapPx).toBe(24);
    expect(normalized.geometry.fontSizePx).toBe(18);
    expect(normalized.tabs.headerPosition).toBe('top');
    expect(normalized.tabs.closeButtons).toBe(false);
    expect(normalized.dnd.overlayOpacity).toBe(0.6);
    expect(normalized.dnd.tabIndicator).toBe('line');
    expect(normalized.chartSeries).toHaveLength(10);
  });

  it('decodes only genuine theme exports and rejects foreign JSON', () => {
    const exported = JSON.stringify({
      kind: 'nai.lattice.appearance',
      version: 1,
      settings: { ...defaultAppearance(), name: 'Imported' },
    });
    const accepted = decodeImportedAppearance(exported);
    expect(accepted.error).toBeNull();
    expect(accepted.settings.name).toBe('Imported');

    expect(decodeImportedAppearance('{"kind":"something-else"}').error).not.toBeNull();
    expect(decodeImportedAppearance('{').error).not.toBeNull();
  });

  it('exposes four presets but keeps Saigon canonical', () => {
    expect(APPEARANCE_PRESETS[0]?.id).toBe('saigon');
    expect(APPEARANCE_PRESETS.map((preset) => preset.id)).toContain('saigon-high-contrast');
  });
});

describe('appearance persistence', () => {
  it('persists, restores and resets independently from the workspace', () => {
    const storage = new MemoryStorage();
    storage.setItem('nai.lattice.workspace.v1', '{"version":4}');
    const controller = new AppearanceController(storage, () => '2026-11-26T00:00:00.000Z');
    controller.setSemanticColor('accent', '#D8448C');
    controller.setTabs({ closeButtons: false });
    controller.setDensity('comfortable');

    const raw = storage.getItem(APPEARANCE_STORAGE_KEY);
    expect(raw).not.toBeNull();
    const parsed = JSON.parse(raw ?? '{}') as { version: number; active: { semantic: { accent: string } } };
    expect(parsed.version).toBe(1);
    expect(parsed.active.semantic.accent).toBe('#D8448C');
    expect(document.documentElement.dataset['naiCloseButtons']).toBe('false');

    const restored = new AppearanceController(storage);
    expect(restored.settings.value.semantic.accent).toBe('#D8448C');
    expect(restored.settings.value.tabs.closeButtons).toBe(false);
    expect(restored.settings.value.geometry.density).toBe('comfortable');

    restored.reset();
    expect(restored.settings.value.semantic.accent).toBe('#50D1BA');
    expect(storage.getItem('nai.lattice.workspace.v1')).toBe('{"version":4}');
  });

  it('propagates a primitive edit to tokens still derived from it', () => {
    const controller = new AppearanceController(new MemoryStorage());
    controller.setPaletteColor('turquoise', '#123456');
    expect(controller.settings.value.semantic.accent).toBe('#123456');
    expect(controller.settings.value.moduleFamilies.host.accent).toBe('#123456');
    expect(controller.settings.value.chartSeries[0]).toBe('#123456');

    // An explicit semantic override is protected from the next primitive edit.
    controller.setSemanticColor('accent', '#D8448C');
    controller.setPaletteColor('turquoise', '#036D59');
    expect(controller.settings.value.semantic.accent).toBe('#D8448C');
  });

  it('saves and applies named appearance presets', () => {
    const storage = new MemoryStorage();
    const controller = new AppearanceController(storage);
    controller.setSemanticColor('accent', '#B950C1');
    const preset = controller.saveNamedPreset('Violet mode');
    expect(controller.state.value.presets[0]?.name).toBe('Violet mode');
    controller.reset();
    expect(controller.settings.value.semantic.accent).toBe('#50D1BA');
    controller.applyNamedPreset(preset.id);
    expect(controller.settings.value.semantic.accent).toBe('#B950C1');
    controller.deleteNamedPreset(preset.id);
    expect(controller.state.value.presets).toHaveLength(0);
  });

  it('archives malformed appearance JSON instead of applying it', () => {
    const storage = new MemoryStorage();
    storage.setItem(APPEARANCE_STORAGE_KEY, '{not-json');
    const decoded = decodeAppearanceDocument(storage.getItem(APPEARANCE_STORAGE_KEY));
    expect(decoded.reason).toBe('malformed');
    expect(decoded.notice).not.toBeNull();
    expect(decoded.document.active.name).toBe('Lattice');
  });

  it('feeds the canvas chart contract from the same live tokens', async () => {
    const { CHART_COLORS } = await import('../src/charts/palette');
    appearanceController.setSemanticColor('accent', '#D8448C');
    appearanceController.setChartColour(0, '#036D59');
    expect(CHART_COLORS.accent).toBe('#D8448C');
    expect(CHART_COLORS.series[0]).toBe('#036D59');
    appearanceController.reset();
  });
});
