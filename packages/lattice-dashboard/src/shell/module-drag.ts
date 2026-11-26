/**
 * Pointer-driven catalog → workspace drag.
 *
 * Dockview's internal tab/group drag runs on its pointer backend. The catalog
 * is outside Dockview, so it uses the same pointer-event semantics rather than
 * HTML5 drag-and-drop: the native workstation runs in WebView2, where an
 * enabled OS drag-drop handler suppresses HTML5 dragstart. Pointer events are
 * reliable in the browser, WebView2 and touch input, and they let us animate a
 * real preview without recreating any panel.
 */
import type { CatalogModule } from '../extensions/catalog';
import type { ModuleFamily } from '../theme/saigon';

export type DropDirection = 'within' | 'left' | 'right' | 'above' | 'below';
export type IndicatorKind = 'tab' | 'group' | 'split';

export interface Point {
  x: number;
  y: number;
}

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface IndicatorRect extends Rect {
  kind: IndicatorKind;
}

export interface ModuleDropTarget {
  groupId: string;
  direction: DropDirection;
  /** Insertion index when dropping into a tab strip. */
  tabIndex?: number;
  indicator: IndicatorRect;
}

export interface CatalogDragPreview {
  module: CatalogModule;
  family: ModuleFamily;
  accent: string;
}

/**
 * Cursor quadrant within a group. The middle band resolves to `within`, which
 * keeps tab merging easy while the outer 28% creates a split.
 */
export function splitDirection(rect: Rect, point: Point, edgeRatio = 0.28): DropDirection {
  if (rect.width <= 0 || rect.height <= 0) return 'within';
  const x = (point.x - rect.left) / rect.width;
  const y = (point.y - rect.top) / rect.height;
  const left = x < edgeRatio;
  const right = x > 1 - edgeRatio;
  const top = y < edgeRatio;
  const bottom = y > 1 - edgeRatio;
  // Corners prefer the horizontal split for predictable wide-screen docking.
  if (left) return 'left';
  if (right) return 'right';
  if (top) return 'above';
  if (bottom) return 'below';
  return 'within';
}

/** Insertion index for a tab strip using tab midpoints (x or y axis). */
export function tabInsertIndex(
  tabs: readonly Rect[],
  position: number,
  axis: 'x' | 'y' = 'x',
): number {
  for (let index = 0; index < tabs.length; index += 1) {
    const tab = tabs[index];
    if (tab === undefined) continue;
    const start = axis === 'x' ? tab.left : tab.top;
    const size = axis === 'x' ? tab.width : tab.height;
    if (position < start + size / 2) return index;
  }
  return tabs.length;
}

/** Insertion indicator: a 3px line at the tab edge. */
export function tabIndicator(
  tabs: readonly Rect[],
  index: number,
  strip: Rect,
  axis: 'x' | 'y' = 'x',
): IndicatorRect {
  const before = tabs[index - 1];
  const after = tabs[index];
  if (axis === 'y') {
    let top: number;
    if (after !== undefined) top = after.top;
    else if (before !== undefined) top = before.top + before.height;
    else top = strip.top;
    return { left: strip.left, top, width: strip.width, height: 3, kind: 'tab' };
  }
  let left: number;
  if (after !== undefined) left = after.left;
  else if (before !== undefined) left = before.left + before.width;
  else left = strip.left;
  return { left, top: strip.top, width: 3, height: strip.height, kind: 'tab' };
}

/** Overlay geometry for a split or full-group drop. */
export function groupIndicator(rect: Rect, direction: DropDirection): IndicatorRect {
  switch (direction) {
    case 'left':
      return { left: rect.left, top: rect.top, width: Math.round(rect.width / 2), height: rect.height, kind: 'split' };
    case 'right':
      return {
        left: rect.left + Math.round(rect.width / 2),
        top: rect.top,
        width: Math.round(rect.width / 2),
        height: rect.height,
        kind: 'split',
      };
    case 'above':
      return { left: rect.left, top: rect.top, width: rect.width, height: Math.round(rect.height / 2), kind: 'split' };
    case 'below':
      return {
        left: rect.left,
        top: rect.top + Math.round(rect.height / 2),
        width: rect.width,
        height: Math.round(rect.height / 2),
        kind: 'split',
      };
    case 'within':
    default:
      return { left: rect.left, top: rect.top, width: rect.width, height: rect.height, kind: 'group' };
  }
}

export interface CatalogDragSessionOptions {
  preview: CatalogDragPreview;
  startEvent: PointerEvent;
  /** Resolve the drop target from a viewport point, or null when outside. */
  resolve: (point: Point) => ModuleDropTarget | null;
  /** Called once when the gesture passes the movement threshold. */
  onActivate: () => void;
  onMove: (point: Point, target: ModuleDropTarget | null) => void;
  onDrop: (target: ModuleDropTarget, module: CatalogModule) => void;
  onCancel: () => void;
  thresholdPx?: number;
}

function ghostMarkup(preview: CatalogDragPreview): HTMLDivElement {
  const ghost = document.createElement('div');
  ghost.className = 'nai-drag-ghost';
  ghost.setAttribute('aria-hidden', 'true');
  ghost.style.setProperty('--nai-drag-accent', preview.accent);

  const mark = document.createElement('span');
  mark.className = 'nai-drag-ghost__mark';
  const body = document.createElement('span');
  body.className = 'nai-drag-ghost__body';
  const name = document.createElement('strong');
  name.textContent = preview.module.name;
  const meta = document.createElement('span');
  meta.textContent = preview.module.kind === 'extension' ? 'Installed extension' : 'Built-in module';
  body.append(name, meta);
  ghost.append(mark, body);

  const hint = document.createElement('span');
  hint.className = 'nai-drag-ghost__hint';
  hint.textContent = 'Drop on a tab or pane edge';
  ghost.append(hint);
  return ghost;
}

/**
 * Starts the pointer gesture immediately; the preview only appears after the
 * threshold so a plain click still activates the catalog row.
 */
export function beginCatalogDrag(options: CatalogDragSessionOptions): () => void {
  const threshold = options.thresholdPx ?? 6;
  const start = { x: options.startEvent.clientX, y: options.startEvent.clientY };
  const startPointerId = options.startEvent.pointerId;
  let active = false;
  let finished = false;
  let ghost: HTMLDivElement | null = null;
  let lastTarget: ModuleDropTarget | null = null;
  let capturedPointer: number | null = null;
  const previousUserSelect = document.body.style.userSelect;

  const moveGhost = (point: Point): void => {
    if (ghost === null) return;
    ghost.style.transform = `translate3d(${Math.round(point.x + 14)}px, ${Math.round(point.y + 12)}px, 0)`;
  };

  const activate = (event: PointerEvent): void => {
    active = true;
    document.body.classList.add('nai-dragging-module');
    document.body.style.userSelect = 'none';
    ghost = ghostMarkup(options.preview);
    document.body.append(ghost);
    moveGhost({ x: event.clientX, y: event.clientY });
    // Capture on <body> so pointermove keeps flowing when the cursor crosses
    // a sandboxed extension iframe; an iframe otherwise owns those events.
    try {
      document.body.setPointerCapture(event.pointerId);
      capturedPointer = event.pointerId;
    } catch {
      capturedPointer = null;
    }
    // Suppress the click derived from this pointer gesture. It is removed
    // right after the click (or on the next task if no click follows).
    window.addEventListener('click', suppressClick, true);
    options.onActivate();
  };

  const suppressClick = (event: MouseEvent): void => {
    event.preventDefault();
    event.stopPropagation();
  };

  const cleanup = (): void => {
    if (finished) return;
    finished = true;
    window.removeEventListener('pointermove', onMove, true);
    window.removeEventListener('pointerup', onUp, true);
    window.removeEventListener('pointercancel', onCancel, true);
    window.removeEventListener('lostpointercapture', onLostCapture, true);
    window.removeEventListener('blur', onWindowBlur);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('keydown', onKey, true);
    document.body.classList.remove('nai-dragging-module');
    document.body.style.userSelect = previousUserSelect;
    if (capturedPointer !== null) {
      try {
        if (document.body.hasPointerCapture(capturedPointer)) {
          document.body.releasePointerCapture(capturedPointer);
        }
      } catch {
        // The pointer may already be gone; cleanup is still complete.
      }
      capturedPointer = null;
    }
    ghost?.remove();
    ghost = null;
    if (active) {
      // `click` fires after pointerup in the same task; remove on the next
      // task so the gesture's click is still suppressed but later clicks work.
      window.setTimeout(() => window.removeEventListener('click', suppressClick, true), 0);
    }
  };

  const finish = (dropped: boolean): void => {
    const target = lastTarget;
    const module = options.preview.module;
    try {
      if (dropped && target !== null) {
        options.onDrop(target, module);
      } else if (active) {
        options.onCancel();
      }
    } finally {
      cleanup();
    }
  };

  const onMove = (event: PointerEvent): void => {
    if (finished || event.pointerId !== startPointerId) return;
    const point = { x: event.clientX, y: event.clientY };
    if (!active) {
      const distance = Math.hypot(point.x - start.x, point.y - start.y);
      if (distance < threshold) return;
      activate(event);
    }
    event.preventDefault();
    event.stopPropagation();
    moveGhost(point);
    lastTarget = options.resolve(point);
    options.onMove(point, lastTarget);
  };

  const onUp = (event: PointerEvent): void => {
    if (finished || event.pointerId !== startPointerId) return;
    event.preventDefault();
    event.stopPropagation();
    finish(active);
  };

  const onCancel = (event?: PointerEvent): void => {
    if (finished) return;
    if (event !== undefined && event.pointerId !== startPointerId) return;
    finish(false);
  };

  const onLostCapture = (event: PointerEvent): void => {
    if (finished || event.pointerId !== startPointerId) return;
    finish(false);
  };

  const onWindowBlur = (): void => {
    if (finished) return;
    finish(false);
  };

  const onVisibilityChange = (): void => {
    if (document.visibilityState === 'hidden') finish(false);
  };

  const onKey = (event: KeyboardEvent): void => {
    if (event.key === 'Escape' && active) {
      event.preventDefault();
      finish(false);
    }
  };

  window.addEventListener('pointermove', onMove, true);
  window.addEventListener('pointerup', onUp, true);
  window.addEventListener('pointercancel', onCancel, true);
  window.addEventListener('lostpointercapture', onLostCapture, true);
  window.addEventListener('blur', onWindowBlur);
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('keydown', onKey, true);

  return () => finish(false);
}
