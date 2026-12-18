/**
 * Deterministic workspace-operation state machine.
 *
 * This is the contract the dashboard UI expects from Dockview: one owning group
 * per panel, unique panel and iframe identities, no orphaned panels, and an FDC3
 * generation that changes only on reconnect. Seeded tests run the same compound
 * operations as pointer acceptance and validate the model after every step.
 *
 * It does not emulate Dockview internals; it makes the expected ownership
 * behaviour testable independently of the DOM.
 */
export type OperationPanelKind = 'builtin' | 'extension' | 'fdc3';

export interface OperationPanel {
  id: string;
  kind: OperationPanelKind;
  instanceId: string;
  groupId: string;
  /** Extension panels keep one opaque-origin iframe per instance. */
  iframeId: string | null;
  /** FDC3 app panels carry the connection generation shown to the operator. */
  fdc3Generation: number;
  title: string;
}

export interface OperationGroup {
  id: string;
  panels: string[];
  floating: boolean;
}

export interface WorkspaceOperationModel {
  panels: Partial<Record<string, OperationPanel>>;
  groups: Partial<Record<string, OperationGroup>>;
  /** Stable serialization order for panels. */
  order: string[];
  nextPanel: number;
  nextGroup: number;
}

export type WorkspaceOperation =
  | { kind: 'add'; panelId: string; panelKind: OperationPanelKind; groupId?: string; title?: string }
  | { kind: 'movePanel'; panelId: string; toGroupId: string; index?: number }
  | { kind: 'moveGroup'; fromGroupId: string; toGroupId: string }
  | { kind: 'floatPanel'; panelId: string; floatingGroupId: string }
  | { kind: 'redockGroup'; fromGroupId: string; toGroupId: string }
  | { kind: 'duplicate'; panelId: string; newPanelId: string }
  | { kind: 'close'; panelId: string }
  | { kind: 'reconnectFdc3'; panelId: string };

export function createWorkspaceModel(): WorkspaceOperationModel {
  return { panels: {}, groups: {}, order: [], nextPanel: 1, nextGroup: 1 };
}

export function cloneWorkspaceModel(model: WorkspaceOperationModel): WorkspaceOperationModel {
  const panels: Record<string, OperationPanel> = {};
  for (const [id, panel] of Object.entries(model.panels)) {
    if (panel !== undefined) panels[id] = { ...panel };
  }
  const groups: Record<string, OperationGroup> = {};
  for (const [id, group] of Object.entries(model.groups)) {
    if (group !== undefined) groups[id] = { ...group, panels: [...group.panels] };
  }
  return { ...model, panels, groups, order: [...model.order] };
}

function removeFromGroup(group: OperationGroup, panelId: string): void {
  group.panels = group.panels.filter((id) => id !== panelId);
}

function insertIntoGroup(group: OperationGroup, panelId: string, index?: number): void {
  const at = index === undefined ? group.panels.length : Math.max(0, Math.min(index, group.panels.length));
  group.panels.splice(at, 0, panelId);
}

function ensureGroup(model: WorkspaceOperationModel, groupId: string, floating = false): OperationGroup {
  const existing = model.groups[groupId];
  if (existing !== undefined) return existing;
  const created: OperationGroup = { id: groupId, panels: [], floating };
  model.groups[groupId] = created;
  return created;
}

function dropEmptyGroup(model: WorkspaceOperationModel, groupId: string): void {
  const group = model.groups[groupId];
  if (group !== undefined && group.panels.length === 0) delete model.groups[groupId];
}

export function applyWorkspaceOperation(
  source: WorkspaceOperationModel,
  operation: WorkspaceOperation,
): WorkspaceOperationModel {
  const model = cloneWorkspaceModel(source);
  switch (operation.kind) {
    case 'add': {
      if (model.panels[operation.panelId] !== undefined) {
        throw new Error(`panel ${operation.panelId} already exists`);
      }
      const groupId = operation.groupId ?? `group-${model.nextGroup++}`;
      const group = ensureGroup(model, groupId);
      const panel: OperationPanel = {
        id: operation.panelId,
        kind: operation.panelKind,
        instanceId: operation.panelId,
        groupId,
        iframeId: operation.panelKind === 'extension' ? `iframe-${operation.panelId}` : null,
        fdc3Generation: operation.panelKind === 'fdc3' ? 1 : 0,
        title: operation.title ?? operation.panelId,
      };
      model.panels[panel.id] = panel;
      model.order.push(panel.id);
      insertIntoGroup(group, panel.id);
      return model;
    }
    case 'movePanel': {
      const panel = model.panels[operation.panelId];
      if (panel === undefined) throw new Error(`unknown panel ${operation.panelId}`);
      const target = ensureGroup(model, operation.toGroupId);
      const sourceGroup = model.groups[panel.groupId];
      if (sourceGroup !== undefined) removeFromGroup(sourceGroup, panel.id);
      panel.groupId = target.id;
      insertIntoGroup(target, panel.id, operation.index);
      if (sourceGroup !== undefined && sourceGroup.id !== target.id) dropEmptyGroup(model, sourceGroup.id);
      return model;
    }
    case 'moveGroup': {
      if (operation.fromGroupId === operation.toGroupId) return model;
      const sourceGroup = model.groups[operation.fromGroupId];
      if (sourceGroup === undefined) return model;
      const target = ensureGroup(model, operation.toGroupId);
      for (const panelId of [...sourceGroup.panels]) {
        const panel = model.panels[panelId];
        if (panel === undefined) continue;
        removeFromGroup(sourceGroup, panelId);
        panel.groupId = target.id;
        insertIntoGroup(target, panelId);
      }
      delete model.groups[sourceGroup.id];
      return model;
    }
    case 'floatPanel': {
      const panel = model.panels[operation.panelId];
      if (panel === undefined) throw new Error(`unknown panel ${operation.panelId}`);
      const floating = ensureGroup(model, operation.floatingGroupId, true);
      const sourceGroup = model.groups[panel.groupId];
      if (sourceGroup !== undefined) removeFromGroup(sourceGroup, panel.id);
      panel.groupId = floating.id;
      insertIntoGroup(floating, panel.id);
      if (sourceGroup !== undefined && sourceGroup.id !== floating.id) dropEmptyGroup(model, sourceGroup.id);
      // A float/redock is a reparent, never a new iframe or FDC3 connection.
      return model;
    }
    case 'redockGroup': {
      return applyWorkspaceOperation(model, {
        kind: 'moveGroup',
        fromGroupId: operation.fromGroupId,
        toGroupId: operation.toGroupId,
      });
    }
    case 'duplicate': {
      const panel = model.panels[operation.panelId];
      if (panel === undefined) throw new Error(`unknown panel ${operation.panelId}`);
      if (model.panels[operation.newPanelId] !== undefined) {
        throw new Error(`panel ${operation.newPanelId} already exists`);
      }
      const group = ensureGroup(model, panel.groupId);
      const duplicate: OperationPanel = {
        ...panel,
        id: operation.newPanelId,
        instanceId: operation.newPanelId,
        // A duplicated extension gets a fresh opaque-origin iframe; a
        // duplicated FDC3 app starts a fresh connection generation.
        iframeId: panel.kind === 'extension' ? `iframe-${operation.newPanelId}` : null,
        fdc3Generation: panel.kind === 'fdc3' ? 1 : 0,
      };
      model.panels[duplicate.id] = duplicate;
      model.order.push(duplicate.id);
      insertIntoGroup(group, duplicate.id);
      return model;
    }
    case 'close': {
      const panel = model.panels[operation.panelId];
      if (panel === undefined) return model;
      const group = model.groups[panel.groupId];
      if (group !== undefined) removeFromGroup(group, panel.id);
      delete model.panels[panel.id];
      model.order = model.order.filter((id) => id !== panel.id);
      if (group !== undefined) dropEmptyGroup(model, group.id);
      return model;
    }
    case 'reconnectFdc3': {
      const panel = model.panels[operation.panelId];
      if (panel === undefined || panel.kind !== 'fdc3') return model;
      panel.fdc3Generation += 1;
      return model;
    }
    default:
      return model;
  }
}

export function validateWorkspaceModel(model: WorkspaceOperationModel): string[] {
  const violations: string[] = [];
  const panelIds = Object.keys(model.panels);
  const groupIds = Object.keys(model.groups);
  if (panelIds.length !== model.order.length) violations.push('panel order length does not match panels');
  if (new Set(model.order).size !== model.order.length) violations.push('panel order contains duplicates');
  for (const id of panelIds) if (!model.order.includes(id)) violations.push(`panel ${id} is missing from order`);
  for (const id of model.order) if (model.panels[id] === undefined) violations.push(`order references missing panel ${id}`);
  for (const [key, panel] of Object.entries(model.panels)) {
    if (panel !== undefined && key !== panel.id) {
      violations.push(`panel key ${key} does not match panel id ${panel.id}`);
    }
  }

  const memberships = new Map<string, string[]>();
  for (const group of Object.values(model.groups).filter((value): value is OperationGroup => value !== undefined)) {
    for (const panelId of group.panels) {
      const entries = memberships.get(panelId) ?? [];
      entries.push(group.id);
      memberships.set(panelId, entries);
      if (model.panels[panelId] === undefined) violations.push(`group ${group.id} references missing panel ${panelId}`);
    }
  }
  for (const [panelId, entries] of memberships) {
    if (entries.length !== 1) violations.push(`panel ${panelId} belongs to ${entries.length} groups`);
    const panel = model.panels[panelId];
    if (panel !== undefined && entries.length === 1 && entries[0] !== panel.groupId) {
      violations.push(`panel ${panelId} groupId ${panel.groupId} disagrees with membership ${entries[0]}`);
    }
  }
  for (const panel of Object.values(model.panels).filter((value): value is OperationPanel => value !== undefined)) {
    if (model.groups[panel.groupId] === undefined) {
      violations.push(`panel ${panel.id} references missing group ${panel.groupId}`);
    }
    if ((memberships.get(panel.id) ?? []).length !== 1) {
      violations.push(`panel ${panel.id} is not listed in exactly one group`);
    }
    if (panel.kind === 'extension') {
      if (panel.iframeId === null) violations.push(`extension ${panel.id} has no iframe identity`);
    } else if (panel.iframeId !== null) {
      violations.push(`non-extension ${panel.id} unexpectedly owns an iframe`);
    }
    if (panel.kind === 'fdc3') {
      if (panel.fdc3Generation < 1) violations.push(`FDC3 panel ${panel.id} has generation ${panel.fdc3Generation}`);
    } else if (panel.fdc3Generation !== 0) {
      violations.push(`non-FDC3 panel ${panel.id} carries an FDC3 generation`);
    }
  }

  const iframeIds = Object.values(model.panels)
    .filter((panel): panel is OperationPanel => panel !== undefined)
    .map((panel) => panel.iframeId)
    .filter((id): id is string => id !== null);
  if (new Set(iframeIds).size !== iframeIds.length) violations.push('extension iframe identities are not unique');
  for (const id of groupIds) {
    if (model.groups[id]?.id !== id) violations.push(`group record ${id} has a mismatched id`);
  }
  return violations;
}

export interface SerializedOperationModel {
  panels: Record<string, OperationPanel>;
  groups: Record<string, OperationGroup>;
  order: string[];
}

export function serializeWorkspaceModel(model: WorkspaceOperationModel): SerializedOperationModel {
  const panels: Record<string, OperationPanel> = {};
  for (const id of model.order) {
    const panel = model.panels[id];
    if (panel !== undefined) panels[id] = { ...panel };
  }
  const groups: Record<string, OperationGroup> = {};
  for (const [id, group] of Object.entries(model.groups)) {
    if (group === undefined) continue;
    groups[id] = { ...group, panels: [...group.panels] };
  }
  return { panels, groups, order: [...model.order] };
}

export function restoreWorkspaceModel(serialized: SerializedOperationModel): WorkspaceOperationModel {
  return {
    panels: Object.fromEntries(Object.entries(serialized.panels).map(([id, panel]) => [id, { ...panel }])),
    groups: Object.fromEntries(
      Object.entries(serialized.groups).map(([id, group]) => [id, { ...group, panels: [...group.panels] }]),
    ),
    order: [...serialized.order],
    nextPanel: serialized.order.length + 1,
    nextGroup: Object.keys(serialized.groups).length + 1,
  };
}

/** Deterministic PRNG for reproducible operation sequences. */
function mulberry32(seed: number): () => number {
  let value = seed >>> 0;
  return () => {
    value = (value + 0x6d2b79f5) >>> 0;
    let result = Math.imul(value ^ (value >>> 15), 1 | value);
    result ^= result + Math.imul(result ^ (result >>> 7), 61 | result);
    return ((result ^ (result >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The exact previously failing compound sequence, expressed as ownership
 * operations: merge the right group into the left, float the active extension,
 * redock it into a new group, then move it to the traces group.
 */
export function compoundDockingSequence(): WorkspaceOperationModel {
  let model = createWorkspaceModel();
  for (const [id, kind, title] of [
    ['log-tail', 'builtin', 'Log Tail'],
    ['overview', 'builtin', 'Overview'],
    ['lusi', 'extension', 'LUSI Engine'],
    ['hive', 'extension', "CyberLuke's BEEHIVE"],
    ['pulse', 'extension', 'Runtime Pulse'],
    ['health', 'builtin', 'Health & Stream'],
    ['storage', 'builtin', 'Storage'],
    ['components', 'builtin', 'Components'],
    ['host', 'builtin', 'Host & GPU'],
    ['traces', 'builtin', 'Traces'],
  ] as const) {
    model = applyWorkspaceOperation(model, {
      kind: 'add',
      panelId: id,
      panelKind: kind,
      groupId: id === 'health' || id === 'storage' || id === 'components' || id === 'host'
        ? 'group-right'
        : id === 'traces'
          ? 'group-bottom'
          : 'group-left',
      title,
    });
  }
  // Group merge: the right group's panels move into the left group.
  model = applyWorkspaceOperation(model, {
    kind: 'moveGroup',
    fromGroupId: 'group-right',
    toGroupId: 'group-left',
  });
  // Float the active extension, then redock it into a new group (the failing
  // self-overlapping target path), then move it to the traces group.
  model = applyWorkspaceOperation(model, { kind: 'floatPanel', panelId: 'lusi', floatingGroupId: 'group-float' });
  model = applyWorkspaceOperation(model, {
    kind: 'redockGroup',
    fromGroupId: 'group-float',
    toGroupId: 'group-redock',
  });
  model = applyWorkspaceOperation(model, { kind: 'movePanel', panelId: 'lusi', toGroupId: 'group-bottom' });
  return model;
}

export interface SeededOperationResult {
  seed: number;
  operations: WorkspaceOperation[];
  model: WorkspaceOperationModel;
  violations: string[];
  failedAt: number | null;
}

/**
 * Runs a deterministic mixed operation sequence. The generator only emits
 * operations that are valid for the current model, so any violation is an
 * ownership-contract failure rather than a random invalid input.
 */
export function runSeededWorkspaceOperations(seed: number, operationCount = 60): SeededOperationResult {
  const random = mulberry32(seed);
  let model = createWorkspaceModel();
  const operations: WorkspaceOperation[] = [];
  let failedAt: number | null = null;
  for (let step = 0; step < operationCount; step += 1) {
    const panelIds = Object.keys(model.panels);
    const groupIds = Object.keys(model.groups);
    const choice = Math.floor(random() * 7);
    let operation: WorkspaceOperation | null = null;
    if (panelIds.length === 0 || (choice === 0 && panelIds.length < 14)) {
      const panelId = `seed-${seed}-${step}`;
      operation = { kind: 'add', panelId, panelKind: random() < 0.3 ? 'extension' : random() < 0.2 ? 'fdc3' : 'builtin' };
    } else if (choice <= 2 && panelIds.length > 0 && groupIds.length > 0) {
      const panelId = panelIds[Math.floor(random() * panelIds.length)] as string;
      const toGroupId = groupIds[Math.floor(random() * groupIds.length)] as string;
      operation = { kind: 'movePanel', panelId, toGroupId };
    } else if (choice === 3 && groupIds.length > 1) {
      const fromGroupId = groupIds[Math.floor(random() * groupIds.length)] as string;
      const toGroupId = groupIds[Math.floor(random() * groupIds.length)] as string;
      operation = { kind: 'moveGroup', fromGroupId, toGroupId };
    } else if (choice === 4 && panelIds.length > 0) {
      const panelId = panelIds[Math.floor(random() * panelIds.length)] as string;
      operation = { kind: 'floatPanel', panelId, floatingGroupId: `float-${seed}-${step}` };
    } else if (choice === 5 && panelIds.length > 0 && panelIds.length < 14) {
      const panelId = panelIds[Math.floor(random() * panelIds.length)] as string;
      operation = { kind: 'duplicate', panelId, newPanelId: `dup-${seed}-${step}` };
    } else if (choice === 6 && panelIds.length > 2) {
      const panelId = panelIds[Math.floor(random() * panelIds.length)] as string;
      operation = { kind: 'close', panelId };
    }
    if (operation === null) continue;
    try {
      model = applyWorkspaceOperation(model, operation);
      operations.push(operation);
      const violations = validateWorkspaceModel(model);
      if (violations.length > 0) {
        failedAt = step;
        return { seed, operations, model, violations, failedAt };
      }
    } catch (error) {
      failedAt = step;
      return { seed, operations, model, violations: [String(error)], failedAt };
    }
  }
  return { seed, operations, model, violations: [], failedAt: null };
}
