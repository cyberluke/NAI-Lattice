import { describe, expect, it } from 'vitest';
import type { SerializedDockview } from 'dockview-core';
import type { DockviewApi } from 'dockview-vue';
import {
  applyWorkspaceOperation,
  compoundDockingSequence,
  createWorkspaceModel,
  restoreWorkspaceModel,
  runSeededWorkspaceOperations,
  serializeWorkspaceModel,
  validateWorkspaceModel,
} from '../src/workspace/operations';
import {
  validateLiveWorkspace,
  validateSerializedWorkspace,
  validateWorkspaceDom,
} from '../src/workspace/invariants';

describe('workspace operation state machine', () => {
  it('keeps ownership valid through the exact compound docking sequence', () => {
    const model = compoundDockingSequence();
    expect(validateWorkspaceModel(model)).toEqual([]);
    expect(model.groups['group-right']).toBeUndefined();
    expect(model.groups['group-float']).toBeUndefined();
    expect(model.panels['lusi']?.groupId).toBe('group-bottom');
    expect(model.panels['lusi']?.iframeId).toBe('iframe-lusi');
    expect(model.panels['beehive']?.iframeId).toBe('iframe-beehive');
    expect(model.panels['pulse']?.iframeId).toBe('iframe-pulse');
  });

  it('rejects a stale group reference after a redock would be the bug', () => {
    const model = compoundDockingSequence();
    const panel = model.panels['lusi'];
    expect(panel).toBeDefined();
    if (panel === undefined) return;
    panel.groupId = 'group-float';
    expect(validateWorkspaceModel(model).join('\n')).toContain('group-float');
  });

  it('does not recreate an iframe or FDC3 connection on reparent', () => {
    let model = createWorkspaceModel();
    model = applyWorkspaceOperation(model, {
      kind: 'add',
      panelId: 'signal',
      panelKind: 'fdc3',
      title: 'NAI Signal',
    });
    model = applyWorkspaceOperation(model, { kind: 'add', panelId: 'lusi', panelKind: 'extension' });
    const signalIframe = model.panels['signal']?.iframeId;
    const lusiIframe = model.panels['lusi']?.iframeId;
    model = applyWorkspaceOperation(model, {
      kind: 'floatPanel',
      panelId: 'lusi',
      floatingGroupId: 'float-lusi',
    });
    model = applyWorkspaceOperation(model, {
      kind: 'redockGroup',
      fromGroupId: 'float-lusi',
      toGroupId: 'redocked',
    });
    model = applyWorkspaceOperation(model, { kind: 'movePanel', panelId: 'lusi', toGroupId: 'redocked' });
    expect(model.panels['lusi']?.iframeId).toBe(lusiIframe);
    expect(model.panels['signal']?.iframeId).toBe(signalIframe);
    expect(model.panels['signal']?.fdc3Generation).toBe(1);
    model = applyWorkspaceOperation(model, { kind: 'reconnectFdc3', panelId: 'signal' });
    expect(model.panels['signal']?.fdc3Generation).toBe(2);
    expect(validateWorkspaceModel(model)).toEqual([]);
  });

  it('creates a fresh iframe for a duplicate and keeps identities unique', () => {
    let model = createWorkspaceModel();
    model = applyWorkspaceOperation(model, { kind: 'add', panelId: 'lusi', panelKind: 'extension' });
    model = applyWorkspaceOperation(model, { kind: 'duplicate', panelId: 'lusi', newPanelId: 'lusi-2' });
    expect(model.panels['lusi-2']?.iframeId).toBe('iframe-lusi-2');
    expect(model.panels['lusi']?.iframeId).not.toBe(model.panels['lusi-2']?.iframeId);
    expect(validateWorkspaceModel(model)).toEqual([]);
  });

  it('survives seeded compound operation sequences with no ownership violation', () => {
    for (let seed = 1; seed <= 200; seed += 1) {
      const result = runSeededWorkspaceOperations(seed, 80);
      expect(result.failedAt, `seed ${seed}`).toBeNull();
      expect(result.violations, `seed ${seed}`).toEqual([]);
      expect(validateWorkspaceModel(result.model), `seed ${seed}`).toEqual([]);
    }
  });

  it('round-trips the operation model through layout serialization', () => {
    const model = compoundDockingSequence();
    const serialized = serializeWorkspaceModel(model);
    const restored = restoreWorkspaceModel(serialized);
    expect(validateWorkspaceModel(restored)).toEqual([]);
    expect(restored.panels['lusi']?.groupId).toBe(model.panels['lusi']?.groupId);
    expect(restored.panels['lusi']?.iframeId).toBe(model.panels['lusi']?.iframeId);
  });
});

describe('workspace invariant probes', () => {
  it('detects a stale live panel group reference', () => {
    const group = {
      id: 'g1',
      panels: [] as unknown[],
    };
    const panel = {
      id: 'p1',
      group,
      params: { moduleType: 'log-tail', instanceId: 'p1' },
    };
    group.panels.push(panel);
    const healthy = { groups: [group], panels: [panel] } as unknown as DockviewApi;
    expect(validateLiveWorkspace(healthy).ok).toBe(true);

    const stale = { ...panel, group: { id: 'gone', panels: [] } };
    const broken = { groups: [group], panels: [stale] } as unknown as DockviewApi;
    const report = validateLiveWorkspace(broken);
    expect(report.ok).toBe(false);
    expect(report.violations.join('\n')).toContain('gone');
  });

  it('detects duplicate serialized identities', () => {
    const layout = {
      panels: {
        'p1': { id: 'p1', params: { moduleType: 'log-tail', instanceId: 'p1' } },
        'p2': { id: 'p1', params: { moduleType: 'log-tail', instanceId: 'p1' } },
      },
    } as unknown as SerializedDockview;
    const report = validateSerializedWorkspace(layout);
    expect(report.ok).toBe(false);
    expect(report.violations.join('\n')).toContain('does not match');
  });

  it('detects duplicate DOM panel ids, iframe instances and invalid FDC3 generations', () => {
    const root = document.createElement('div');
    root.innerHTML = `
      <div class="dv-tab"><span class="lattice-tab" data-panel-instance="p1"></span></div>
      <div class="dv-tab"><span class="lattice-tab" data-panel-instance="p1"></span></div>
      <iframe class="extension-frame" src="/lattice/extensions/nai.lusi.engine/1.1.2/index.html?naiInstance=nai.lusi.engine%401"></iframe>
      <iframe class="extension-frame" src="/lattice/extensions/nai.lusi.engine/1.1.2/index.html?naiInstance=nai.lusi.engine%401"></iframe>
      <div data-fdc3-generation="-1"></div>
    `;
    const report = validateWorkspaceDom(root);
    expect(report.ok).toBe(false);
    expect(report.duplicatePanelIds).toContain('p1');
    expect(report.duplicateExtensionInstanceIds).toContain('nai.lusi.engine@1');
    expect(report.fdc3Generations).toContain(-1);
  });
});
