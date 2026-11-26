import { afterEach, describe, expect, it } from 'vitest';
import type { CatalogModule } from '../src/extensions/catalog';
import {
  beginCatalogDrag,
  groupIndicator,
  splitDirection,
  tabIndicator,
  tabInsertIndex,
  type ModuleDropTarget,
  type Rect,
} from '../src/shell/module-drag';

const rect = (left: number, top: number, width: number, height: number): Rect => ({
  left,
  top,
  width,
  height,
});

const module = {
  kind: 'builtin',
  key: 'log-tail',
  id: 'log-tail',
  name: 'Log Tail',
  description: '',
  version: '1.0.0',
  vendor: { id: 'nai', name: 'NAI' },
  moduleType: 'log-tail',
  intents: [],
  contexts: { publishes: [], subscribes: [] },
} as unknown as CatalogModule;

afterEach(() => {
  document.querySelectorAll('.nai-drag-ghost').forEach((node) => node.remove());
  document.body.classList.remove('nai-dragging-module');
});

describe('workspace drop geometry', () => {
  it('resolves cursor quadrants to split directions', () => {
    const pane = rect(100, 100, 400, 300);
    expect(splitDirection(pane, { x: 110, y: 250 })).toBe('left');
    expect(splitDirection(pane, { x: 490, y: 250 })).toBe('right');
    expect(splitDirection(pane, { x: 300, y: 110 })).toBe('above');
    expect(splitDirection(pane, { x: 300, y: 390 })).toBe('below');
    expect(splitDirection(pane, { x: 300, y: 250 })).toBe('within');
  });

  it('computes tab insertion from midpoints', () => {
    const tabs = [rect(0, 0, 40, 30), rect(40, 0, 40, 30), rect(80, 0, 40, 30)];
    expect(tabInsertIndex(tabs, 5)).toBe(0);
    expect(tabInsertIndex(tabs, 41)).toBe(1);
    expect(tabInsertIndex(tabs, 79)).toBe(2);
    expect(tabInsertIndex(tabs, 200)).toBe(3);
  });

  it('supports vertical tab strips', () => {
    const tabs = [rect(0, 0, 30, 40), rect(0, 40, 30, 40)];
    expect(tabInsertIndex(tabs, 10, 'y')).toBe(0);
    expect(tabInsertIndex(tabs, 45, 'y')).toBe(1);
    const indicator = tabIndicator(tabs, 1, rect(0, 0, 30, 80), 'y');
    expect(indicator).toEqual({ left: 0, top: 40, width: 30, height: 3, kind: 'tab' });
  });

  it('draws tab, group and split indicators in the right geometry', () => {
    const tabs = [rect(0, 0, 40, 30), rect(40, 0, 40, 30)];
    expect(tabIndicator(tabs, 1, rect(0, 0, 80, 30))).toEqual({
      left: 40,
      top: 0,
      width: 3,
      height: 30,
      kind: 'tab',
    });
    expect(groupIndicator(rect(0, 0, 100, 80), 'within')).toMatchObject({
      width: 100,
      height: 80,
      kind: 'group',
    });
    expect(groupIndicator(rect(0, 0, 100, 80), 'right')).toMatchObject({
      left: 50,
      width: 50,
      height: 80,
      kind: 'split',
    });
    expect(groupIndicator(rect(0, 0, 100, 80), 'above')).toMatchObject({
      left: 0,
      top: 0,
      width: 100,
      height: 40,
      kind: 'split',
    });
  });
});

describe('catalog pointer drag', () => {
  it('waits for the movement threshold, shows a preview and drops once', () => {
    const events: string[] = [];
    let dropTarget: ModuleDropTarget | null = null;
    const target: ModuleDropTarget = {
      groupId: 'g1',
      direction: 'within',
      tabIndex: 1,
      indicator: { left: 0, top: 0, width: 3, height: 20, kind: 'tab' },
    };
    beginCatalogDrag({
      preview: { module, family: 'observability', accent: '#CCF5FE' },
      startEvent: new MouseEvent('pointerdown', { button: 0, clientX: 10, clientY: 10 }) as unknown as PointerEvent,
      resolve: () => target,
      onActivate: () => events.push('active'),
      onMove: (_point, next) => {
        dropTarget = next;
      },
      onDrop: () => events.push('drop'),
      onCancel: () => events.push('cancel'),
    });

    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 11, clientY: 11 }));
    expect(events).toEqual([]);
    expect(document.querySelector('.nai-drag-ghost')).toBeNull();

    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 30, clientY: 30 }));
    expect(events).toEqual(['active']);
    expect(document.querySelector('.nai-drag-ghost')).not.toBeNull();
    expect(dropTarget).toEqual(target);

    window.dispatchEvent(new MouseEvent('pointerup', { clientX: 30, clientY: 30 }));
    expect(events).toEqual(['active', 'drop']);
    expect(document.querySelector('.nai-drag-ghost')).toBeNull();
    expect(document.body.classList.contains('nai-dragging-module')).toBe(false);
  });

  it('cancels with Escape without dropping', () => {
    const events: string[] = [];
    beginCatalogDrag({
      preview: { module, family: 'observability', accent: '#CCF5FE' },
      startEvent: new MouseEvent('pointerdown', { button: 0, clientX: 0, clientY: 0 }) as unknown as PointerEvent,
      resolve: () => null,
      onActivate: () => events.push('active'),
      onMove: () => undefined,
      onDrop: () => events.push('drop'),
      onCancel: () => events.push('cancel'),
    });
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 30, clientY: 30 }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(events).toEqual(['active', 'cancel']);
    expect(document.querySelector('.nai-drag-ghost')).toBeNull();
  });

  it('cancels cleanly on window blur, visibility loss and lost capture', () => {
    for (const cancelEvent of ['blur', 'lostpointercapture', 'visibilitychange'] as const) {
      const events: string[] = [];
      beginCatalogDrag({
        preview: { module, family: 'financial', accent: '#FEEB80' },
        startEvent: new MouseEvent('pointerdown', { button: 0, clientX: 0, clientY: 0 }) as unknown as PointerEvent,
        resolve: () => null,
        onActivate: () => events.push('active'),
        onMove: () => undefined,
        onDrop: () => events.push('drop'),
        onCancel: () => events.push('cancel'),
      });
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: 30, clientY: 30 }));
      expect(events).toEqual(['active']);
      expect(document.querySelector('.nai-drag-ghost')).not.toBeNull();
      expect(document.body.classList.contains('nai-dragging-module')).toBe(true);

      if (cancelEvent === 'visibilitychange') {
        const original = Object.getOwnPropertyDescriptor(document, 'visibilityState');
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
        document.dispatchEvent(new Event('visibilitychange'));
        if (original !== undefined) Object.defineProperty(document, 'visibilityState', original);
        else delete (document as unknown as Record<string, unknown>)['visibilityState'];
      } else {
        window.dispatchEvent(new Event(cancelEvent));
      }

      expect(events).toEqual(['active', 'cancel']);
      expect(document.querySelector('.nai-drag-ghost')).toBeNull();
      expect(document.body.classList.contains('nai-dragging-module')).toBe(false);
      expect(document.body.style.userSelect).toBe('');
    }
  });

  it('does nothing when the pointer never crosses the threshold', () => {
    const events: string[] = [];
    beginCatalogDrag({
      preview: { module, family: 'observability', accent: '#CCF5FE' },
      startEvent: new MouseEvent('pointerdown', { button: 0, clientX: 0, clientY: 0 }) as unknown as PointerEvent,
      resolve: () => null,
      onActivate: () => events.push('active'),
      onMove: () => undefined,
      onDrop: () => events.push('drop'),
      onCancel: () => events.push('cancel'),
    });
    window.dispatchEvent(new MouseEvent('pointerup', { clientX: 2, clientY: 2 }));
    expect(events).toEqual([]);
    expect(document.querySelector('.nai-drag-ghost')).toBeNull();
  });
});
