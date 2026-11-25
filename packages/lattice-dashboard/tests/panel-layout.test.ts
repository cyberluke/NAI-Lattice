import { describe, expect, it } from 'vitest';
import panelHostSource from '../src/shell/PanelHost.vue?raw';
import healthSource from '../src/modules/health/HealthPanel.vue?raw';
import storageSource from '../src/modules/storage/StoragePanel.vue?raw';
import componentsSource from '../src/modules/components/ComponentsPanel.vue?raw';
import hostSource from '../src/modules/host/HostPanel.vue?raw';

function cssBlock(source: string, selector: string): string {
  const start = source.indexOf(`${selector} {`);
  expect(start, `${selector} block must exist`).toBeGreaterThan(-1);
  return source.slice(start, source.indexOf('}', start) + 1);
}

describe('panel sizing contract', () => {
  it('does not override a module root display', () => {
    const block = cssBlock(panelHostSource, '.module-root');
    expect(block).not.toContain('display: block');
    expect(block).toContain('width: 100%');
    expect(block).toContain('height: 100%');
    expect(block).toContain('min-height: 0');
  });

  it.each([
    ['health', healthSource, '.health-panel', 'health-scroll nai-scroll'],
    ['storage', storageSource, '.storage-panel', 'storage-scroll nai-scroll'],
    ['components', componentsSource, '.components-panel', 'component-list nai-scroll'],
    ['host', hostSource, '.host-panel', 'host-scroll nai-scroll'],
  ])('%s panel owns a flex column and one nai-scroll pane', (_name, source, rootSelector, scrollerClass) => {
    const root = cssBlock(source, rootSelector);
    expect(root).toContain('display: flex');
    expect(root).toContain('flex-direction: column');
    expect(root).toContain('height: 100%');
    expect(root).toContain('min-height: 0');
    expect(source).toContain(scrollerClass);
  });
});
