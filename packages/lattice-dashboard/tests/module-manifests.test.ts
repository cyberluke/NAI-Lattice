import { describe, expect, it } from 'vitest';
import {
  MODULE_MANIFESTS,
  MODULE_SPECS,
  MODULE_TITLES,
  builtinManifest,
} from '../src/modules/manifests';
import { MODULE_TYPES, type ModuleType } from '../src/modules/spec';
import { projectModuleToolbar } from '../src/modules/project';
import { MODULE_COMPONENTS } from '../src/shell/registry';
import { ExtensionCatalog } from '../src/extensions/catalog';

describe('built-in module manifests', () => {
  it('covers every module type exactly once in persisted order', () => {
    expect(MODULE_SPECS).toHaveLength(MODULE_TYPES.length);
    expect(new Set(MODULE_SPECS.map((manifest) => manifest.moduleType)).size).toBe(
      MODULE_TYPES.length,
    );
    expect(MODULE_SPECS.map((manifest) => manifest.moduleType)).toEqual([...MODULE_TYPES]);
  });

  it('is the single title/description source for the catalog', () => {
    expect(MODULE_TITLES['lusi-aiops']).toBe('LUSI AIOps');
    expect(builtinManifest('lusi-aiops').id).toBe('nai.lattice.lusi-aiops');
    expect(builtinManifest('lusi-aiops').description).toContain('bounded N-Pilot repair handoff');
    expect(builtinManifest('storage').toolbar?.widgets[0]?.ticker?.source).toBe('storage');
  });

  it('keeps the legacy AIOps widget manifest while hiding its catalog row', () => {
    const aiops = builtinManifest('lusi-aiops');
    expect(aiops.toolbar?.widgets[0]?.ticker?.source).toBe('aiops');
    expect(aiops.toolbar?.widgets[0]?.actions[0]?.target).toBe('lusi-aiops');
    const builtins = new ExtensionCatalog().builtins.value;
    expect(builtins.find((module) => module.moduleType === 'lusi-aiops')).toBeUndefined();
    const watchlist = builtins.find((module) => module.moduleType === 'markets-watchlist');
    expect(watchlist?.toolbar?.widgets[0]?.ticker?.refreshMs).toBe(5000);
  });

  it('ships a complete implementation for every manifest', () => {
    for (const moduleType of MODULE_TYPES) {
      expect(MODULE_COMPONENTS[moduleType], `implementation for ${moduleType}`).toBeDefined();
    }
  });

  it('keeps every toolbar widget namespaced and every CTA target resolvable', () => {
    for (const manifest of MODULE_SPECS) {
      for (const widget of manifest.toolbar?.widgets ?? []) {
        expect(widget.id.startsWith(`${manifest.id}.`)).toBe(true);
        for (const action of widget.actions) {
          if (action.kind === 'open-module') {
            expect(MODULE_TYPES).toContain(action.target as ModuleType);
          }
        }
        if (widget.ticker !== undefined) {
          expect(widget.ticker.refreshMs).toBeGreaterThanOrEqual(1000);
          expect(widget.ticker.staleAfterMs).toBeGreaterThanOrEqual(widget.ticker.refreshMs);
          expect(widget.ticker.maxChars).toBeLessThanOrEqual(320);
        }
      }
    }
  });
});

describe('module toolbar projection', () => {
  it('projects a ticker with a real CTA and bounded query definition', () => {
    const manifest = builtinManifest('markets-watchlist');
    const [widget] = projectModuleToolbar(manifest);
    expect(widget).toBeDefined();
    expect(widget?.moduleType).toBe('markets-watchlist');
    expect(widget?.presentation).toContain('ticker');
    expect(widget?.actions).toEqual([
      {
        id: 'open',
        label: 'Open Watchlist',
        kind: 'open-module',
        target: 'markets-watchlist',
      },
    ]);
    expect(widget?.ticker).toMatchObject({
      source: 'markets',
      select: 'quotes',
      template: '{symbol} {price} {changePct}%',
      refreshMs: 5000,
      maxItems: 12,
    });
  });

  it('returns no widgets for a module without a toolbar', () => {
    expect(projectModuleToolbar(MODULE_MANIFESTS.overview)).toEqual([]);
  });
});
