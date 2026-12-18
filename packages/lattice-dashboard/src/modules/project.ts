/**
 * Project a built-in module's declarative toolbar into the host widget-fabric
 * descriptor shape. This is the only adapter between the Lattice module
 * manifest and the desktop toolbar; NAI OS never builds this mapping itself.
 *
 * The projected widget keeps the ticker spec attached so the (host-owned)
 * query orchestrator can execute it without re-reading the module manifest.
 */

import type { ExtensionWidgetDescriptor } from '../extensions/manifest';
import type {
  BuiltinModuleManifest,
  ModuleToolbarWidget,
  ModuleTickerSpec,
} from './spec';

export interface ProjectedModuleWidget extends ExtensionWidgetDescriptor {
  moduleType: string;
  ticker?: ModuleTickerSpec;
}

function openModuleAction(moduleType: string): ExtensionWidgetDescriptor['actions'][number] {
  return {
    id: 'open',
    label: 'Open module',
    kind: 'open-module',
    target: moduleType,
  };
}

export function projectModuleWidget(
  moduleType: string,
  widget: ModuleToolbarWidget,
): ProjectedModuleWidget {
  const actions =
    widget.actions.length > 0 ? widget.actions : [openModuleAction(moduleType)];
  return {
    id: widget.id,
    provider: 'nai.lattice',
    title: widget.title,
    description: widget.description,
    category: widget.category,
    presentation: [...widget.presentation],
    channels: [...widget.channels],
    primaryChannel: widget.primaryChannel,
    sizing: { ...widget.sizing },
    actions: actions.map((action) => ({ ...action })),
    moduleType,
    ...(widget.ticker !== undefined ? { ticker: { ...widget.ticker } } : {}),
  };
}

export function projectModuleToolbar(manifest: BuiltinModuleManifest): ProjectedModuleWidget[] {
  if (manifest.toolbar === undefined) return [];
  return manifest.toolbar.widgets.map((widget) =>
    projectModuleWidget(manifest.moduleType, widget),
  );
}
