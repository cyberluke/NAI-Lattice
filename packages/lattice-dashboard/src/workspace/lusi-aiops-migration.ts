/**
 * LUSI AIOps moved from a built-in panel to the signed `nai.lusi.aiops`
 * extension. Workspace layouts still contain `lusi-aiops` panels, so the
 * migration rewrites those panels in place when the extension is installed.
 * The legacy builtin type remains registered as a fallback when it is not.
 */

import type { ExtensionModuleDescriptor } from '../extensions/catalog';
import {
  EXTENSION_MODULE_TYPE,
  isBuiltinModuleParams,
  type ExtensionModuleParams,
} from './schema';

export interface MigratableWorkspacePanel {
  id: string;
  params: unknown;
  api: {
    updateParameters(params: Record<string, unknown>): void;
  };
}

export function migrateLegacyLusiAiopsPanels(
  panels: readonly MigratableWorkspacePanel[],
  module: ExtensionModuleDescriptor | undefined,
  config: Record<string, unknown>,
): boolean {
  if (module === undefined || !module.loadable) return false;
  let migrated = false;
  for (const panel of panels) {
    if (!isBuiltinModuleParams(panel.params)) continue;
    if (panel.params.moduleType !== 'lusi-aiops') continue;
    const params: ExtensionModuleParams = {
      moduleType: EXTENSION_MODULE_TYPE,
      instanceId: panel.id,
      extensionId: module.id,
      extensionName: module.name,
      extensionVersion: module.version,
      config,
    };
    panel.api.updateParameters(params as unknown as Record<string, unknown>);
    migrated = true;
  }
  return migrated;
}
