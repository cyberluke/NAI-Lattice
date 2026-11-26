/**
 * Workspace model invariants.
 *
 * These are deliberately independent of the visual layer: they assert the
 * ownership contract that Dockview's group model must satisfy after every
 * operation. They are used by the seeded operation tests and by acceptance
 * probes; a violation is a reliability finding, not a cosmetic issue.
 */
import type { DockviewGroupPanel, SerializedDockview } from 'dockview-core';
import type { DockviewApi } from 'dockview-vue';
import { isModuleParams } from './schema';

export interface WorkspaceInvariantReport {
  ok: boolean;
  violations: string[];
  panelIds: string[];
  groupIds: string[];
  extensionInstanceIds: string[];
  duplicatePanelIds: string[];
  duplicateGroupIds: string[];
  duplicateExtensionInstanceIds: string[];
  fdc3Generations: number[];
}

function emptyReport(): WorkspaceInvariantReport {
  return {
    ok: true,
    violations: [],
    panelIds: [],
    groupIds: [],
    extensionInstanceIds: [],
    duplicatePanelIds: [],
    duplicateGroupIds: [],
    duplicateExtensionInstanceIds: [],
    fdc3Generations: [],
  };
}

function duplicates(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) repeated.add(value);
    seen.add(value);
  }
  return [...repeated];
}

/**
 * Live Dockview ownership validation. `panel.group` and `group.panels` are
 * cross-checked in both directions so a stale group reference after a move,
 * merge, float or redock is reported immediately.
 */
export function validateLiveWorkspace(api: DockviewApi): WorkspaceInvariantReport {
  const report = emptyReport();
  const groups = api.groups;
  const panels = api.panels;
  const groupIds = groups.map((group) => group.id);
  const panelIds = panels.map((panel) => panel.id);
  report.groupIds = groupIds;
  report.panelIds = panelIds;
  report.duplicateGroupIds = duplicates(groupIds);
  report.duplicatePanelIds = duplicates(panelIds);
  for (const id of report.duplicateGroupIds) {
    report.violations.push(`group id ${id} is not unique`);
  }
  for (const id of report.duplicatePanelIds) {
    report.violations.push(`panel id ${id} is not unique`);
  }

  const groupById = new Map(groups.map((group) => [group.id, group]));
  const listedInAnyGroup = new Map<string, string[]>();
  for (const group of groups) {
    for (const panel of group.panels) {
      const entries = listedInAnyGroup.get(panel.id) ?? [];
      entries.push(group.id);
      listedInAnyGroup.set(panel.id, entries);
      if (!panelIds.includes(panel.id)) {
        report.violations.push(`group ${group.id} lists panel ${panel.id} which is not in api.panels`);
      }
      if (panel.group?.id !== group.id) {
        report.violations.push(
          `group ${group.id} lists panel ${panel.id} but panel.group is ${panel.group?.id ?? 'missing'}`,
        );
      }
    }
  }

  for (const panel of panels) {
    const group = panel.group as DockviewGroupPanel | undefined;
    if (group === undefined) {
      report.violations.push(`panel ${panel.id} has no group`);
      continue;
    }
    if (!groupById.has(group.id)) {
      report.violations.push(`panel ${panel.id} references group ${group.id} which is not in api.groups`);
    }
    if (!group.panels.some((candidate) => candidate.id === panel.id)) {
      report.violations.push(`group ${group.id} does not list panel ${panel.id}`);
    }
    const memberships = listedInAnyGroup.get(panel.id) ?? [];
    if (memberships.length !== 1) {
      report.violations.push(
        `panel ${panel.id} has ${memberships.length} group memberships (${memberships.join(', ') || 'none'})`,
      );
    }
  }

  const extensionInstanceIds = panels
    .filter((panel) => isModuleParams(panel.params) && 'extensionId' in panel.params)
    .map((panel) => (panel.params as { instanceId: string }).instanceId);
  report.extensionInstanceIds = extensionInstanceIds;
  report.duplicateExtensionInstanceIds = duplicates(extensionInstanceIds);
  for (const id of report.duplicateExtensionInstanceIds) {
    report.violations.push(`extension instance id ${id} is not unique`);
  }

  report.ok = report.violations.length === 0;
  return report;
}

/**
 * Serialized-layout validation. Dockview's fromJSON is the recovery boundary,
 * so the persisted shape must not contain duplicate identities, unknown module
 * params or an indexed panel whose object key disagrees with its id.
 */
export function validateSerializedWorkspace(layout: SerializedDockview): WorkspaceInvariantReport {
  const report = emptyReport();
  const entries = Object.entries(layout.panels ?? {});
  const panels = entries.map(([, panel]) => panel);
  const ids = panels.map((panel) => panel.id);
  report.panelIds = ids;
  report.groupIds = [];
  report.duplicatePanelIds = duplicates(ids);
  for (const id of report.duplicatePanelIds) {
    report.violations.push(`serialized panel id ${id} is not unique`);
  }
  for (const [key, panel] of entries) {
    if (key !== panel.id) {
      report.violations.push(`serialized panel key ${key} does not match panel id ${panel.id}`);
    }
    if (!isModuleParams(panel.params)) {
      report.violations.push(`serialized panel ${panel.id} has unrecognised params`);
    }
  }
  const extensionInstanceIds = panels
    .filter((panel) => isModuleParams(panel.params) && 'extensionId' in panel.params)
    .map((panel) => (panel.params as { instanceId: string }).instanceId);
  report.extensionInstanceIds = extensionInstanceIds;
  report.duplicateExtensionInstanceIds = duplicates(extensionInstanceIds);
  for (const id of report.duplicateExtensionInstanceIds) {
    report.violations.push(`serialized extension instance id ${id} is not unique`);
  }
  report.ok = report.violations.length === 0;
  return report;
}

/**
 * DOM acceptance probe. It sees exactly what the user can interact with:
 * one tab identity per panel, one sandboxed iframe per extension instance, and
 * the FDC3 connection generation shown by an installed FDC3 app panel.
 */
export function validateWorkspaceDom(root: ParentNode = document): WorkspaceInvariantReport {
  const report = emptyReport();
  const tabs = Array.from(
    root.querySelectorAll('.dv-tab [data-panel-instance], .lattice-tab[data-panel-instance]'),
  );
  const panelIds = tabs
    .map((tab) => tab.getAttribute('data-panel-instance'))
    .filter((id): id is string => id !== null && id.length > 0);
  report.panelIds = panelIds;
  report.duplicatePanelIds = duplicates(panelIds);
  for (const id of report.duplicatePanelIds) {
    report.violations.push(`DOM tab panel id ${id} is not unique`);
  }
  const groupIds = Array.from(root.querySelectorAll('.dv-groupview')).map((group, index) => {
    return group.getAttribute('data-group-id') ?? `dom-group-${index}`;
  });
  report.groupIds = groupIds;
  report.duplicateGroupIds = duplicates(groupIds);
  for (const id of report.duplicateGroupIds) {
    report.violations.push(`DOM group id ${id} is not unique`);
  }

  const extensionInstanceIds: string[] = [];
  for (const frame of Array.from(root.querySelectorAll('iframe.extension-frame'))) {
    const src = frame.getAttribute('src');
    if (src === null) continue;
    try {
      const instanceId = new URL(src, 'http://localhost').searchParams.get('naiInstance');
      if (instanceId !== null && instanceId.length > 0) extensionInstanceIds.push(instanceId);
    } catch {
      report.violations.push('extension iframe has an unparsable src');
    }
  }
  report.extensionInstanceIds = extensionInstanceIds;
  report.duplicateExtensionInstanceIds = duplicates(extensionInstanceIds);
  for (const id of report.duplicateExtensionInstanceIds) {
    report.violations.push(`extension iframe instance ${id} is mounted more than once`);
  }

  report.fdc3Generations = Array.from(root.querySelectorAll('[data-fdc3-generation]'))
    .map((element) => Number(element.getAttribute('data-fdc3-generation')))
    .filter((value) => Number.isFinite(value));
  for (const generation of report.fdc3Generations) {
    if (generation < 0) report.violations.push(`FDC3 generation ${generation} is invalid`);
  }

  report.ok = report.violations.length === 0;
  return report;
}

export function mergeReports(...reports: WorkspaceInvariantReport[]): WorkspaceInvariantReport {
  const merged = emptyReport();
  for (const report of reports) {
    merged.violations.push(...report.violations);
    merged.panelIds.push(...report.panelIds);
    merged.groupIds.push(...report.groupIds);
    merged.extensionInstanceIds.push(...report.extensionInstanceIds);
    merged.fdc3Generations.push(...report.fdc3Generations);
  }
  merged.duplicatePanelIds = duplicates(merged.panelIds);
  merged.duplicateGroupIds = duplicates(merged.groupIds);
  merged.duplicateExtensionInstanceIds = duplicates(merged.extensionInstanceIds);
  merged.ok = merged.violations.length === 0;
  return merged;
}
