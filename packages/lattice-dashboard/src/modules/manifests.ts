/**
 * The single built-in module manifest for NAI Lattice.
 *
 * `manifests.json` is the source of truth for module identity, description,
 * toolbar widgets and ticker definitions. The dashboard catalog, the module
 * title map and (later) the fabric-host ticker orchestrator all read this one
 * file; NAI OS must not redeclare any of it.
 */

import raw from './manifests.json';
import {
  MODULE_TYPES,
  validateBuiltinManifests,
  type BuiltinModuleManifest,
  type ModuleType,
} from './spec';

const validation = validateBuiltinManifests(raw);
if (!validation.ok) {
  throw new Error(`invalid built-in module manifests:\n${validation.errors.join('\n')}`);
}

export const MODULE_SPECS: readonly BuiltinModuleManifest[] = validation.modules;

export const MODULE_MANIFESTS: Record<ModuleType, BuiltinModuleManifest> = Object.fromEntries(
  MODULE_SPECS.map((manifest) => [manifest.moduleType, manifest]),
) as Record<ModuleType, BuiltinModuleManifest>;

export const MODULE_TITLES: Record<ModuleType, string> = Object.fromEntries(
  MODULE_SPECS.map((manifest) => [manifest.moduleType, manifest.name]),
) as Record<ModuleType, string>;

export const MODULE_DESCRIPTIONS: Record<ModuleType, string> = Object.fromEntries(
  MODULE_SPECS.map((manifest) => [manifest.moduleType, manifest.description]),
) as Record<ModuleType, string>;

/** Stable order from the spec; `MODULE_TYPES` is the same persisted order. */
export const MODULE_ORDER: readonly ModuleType[] = MODULE_TYPES;

export function builtinManifest(moduleType: ModuleType): BuiltinModuleManifest {
  const manifest = MODULE_MANIFESTS[moduleType];
  if (manifest === undefined) {
    throw new Error(`no built-in manifest for module type ${moduleType}`);
  }
  return manifest;
}
