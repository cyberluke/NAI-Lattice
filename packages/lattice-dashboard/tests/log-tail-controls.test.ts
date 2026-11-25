import { describe, expect, it } from 'vitest';
import logTailSource from '../src/modules/log-tail/LogTail.vue?raw';

describe('log tail controls', () => {
  it('removes the ambiguous Clear view and static LIVE VIEW label', () => {
    expect(logTailSource).not.toContain('@click="clearView"');
    expect(logTailSource).not.toContain('function clearView');
    expect(logTailSource).not.toContain('LIVE VIEW');
    expect(logTailSource).not.toContain('BACK TO LIVE');
    expect(logTailSource).not.toContain('Retained view rows');
    expect(logTailSource).not.toContain('mode-chip');
  });

  it('exposes one interactive state control and precise actions', () => {
    expect(logTailSource).toContain('class="view-state"');
    expect(logTailSource).toContain('onViewStateAction');
    expect(logTailSource).toContain('LATEST');
    expect(logTailSource).toContain('CLEAR FILTERS');
    expect(logTailSource).toContain('aria-label="Remove time filter"');
    expect(logTailSource).toContain('overflow-x: hidden');
  });
});
