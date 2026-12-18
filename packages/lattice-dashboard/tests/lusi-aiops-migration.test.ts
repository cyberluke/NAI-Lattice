import { describe, expect, it } from 'vitest';
import type { ExtensionModuleDescriptor } from '../src/extensions/catalog';
import { migrateLegacyLusiAiopsPanels } from '../src/workspace/lusi-aiops-migration';
import { EXTENSION_MODULE_TYPE } from '../src/workspace/schema';

function extension(loadable = true): ExtensionModuleDescriptor {
  return {
    kind: 'extension',
    id: 'nai.lusi.aiops',
    name: 'LUSI AIOps',
    version: '1.0.0',
    loadable,
    unavailableReason: loadable ? null : 'not installed',
  } as unknown as ExtensionModuleDescriptor;
}

function panel(id: string, moduleType: string) {
  const updates: Array<Record<string, unknown>> = [];
  return {
    id,
    params: {
      moduleType,
      instanceId: id,
    },
    api: {
      updateParameters: (params: Record<string, unknown>) => updates.push(params),
    },
    updates,
  };
}

describe('LUSI AIOps workspace migration', () => {
  it('rewrites only legacy lusi-aiops panels to the signed extension', () => {
    const legacy = panel('panel-1', 'lusi-aiops');
    const other = panel('panel-2', 'host');
    const migrated = migrateLegacyLusiAiopsPanels(
      [legacy, other],
      extension(),
      { },
    );
    expect(migrated).toBe(true);
    expect(legacy.updates).toHaveLength(1);
    expect(legacy.updates[0]).toMatchObject({
      moduleType: EXTENSION_MODULE_TYPE,
      instanceId: 'panel-1',
      extensionId: 'nai.lusi.aiops',
      extensionName: 'LUSI AIOps',
      extensionVersion: '1.0.0',
    });
    expect(other.updates).toHaveLength(0);
  });

  it('leaves the built-in fallback untouched when the extension is absent or unloadable', () => {
    const legacy = panel('panel-1', 'lusi-aiops');
    expect(migrateLegacyLusiAiopsPanels([legacy], undefined, {})).toBe(false);
    expect(migrateLegacyLusiAiopsPanels([legacy], extension(false), {})).toBe(false);
    expect(legacy.updates).toHaveLength(0);
  });
});
