import { describe, expect, it } from 'vitest';
import { duplicateFdc3Descriptor } from '../src/interop/fdc3-web/duplicate';
import type { ApprovedFdc3App } from '../src/interop/fdc3-web/identity';

const ORIGINAL: ApprovedFdc3App = {
  appId: 'fdc3-workbench',
  title: 'FDC3 Workbench',
  url: 'https://fdc3.finos.org/toolbox/fdc3-workbench/',
  origin: 'https://fdc3.finos.org',
  instanceId: 'original-instance',
};

describe('approved FDC3 duplication', () => {
  it('preserves the approved identity and assigns a distinct instance', () => {
    const duplicate = duplicateFdc3Descriptor(
      ORIGINAL,
      () => false,
      () => 'duplicate-instance',
    );
    expect(duplicate).not.toBeNull();
    expect(duplicate?.panelId).toBe('fdc3:duplicate-instance');
    expect(duplicate?.descriptor).toEqual({
      ...ORIGINAL,
      instanceId: 'duplicate-instance',
    });
    expect(ORIGINAL.instanceId).toBe('original-instance');
  });

  it('retries when the generated panel id is already taken', () => {
    const ids = ['taken', 'free'];
    const duplicate = duplicateFdc3Descriptor(
      ORIGINAL,
      (panelId) => panelId === 'fdc3:taken',
      () => ids.shift() ?? 'exhausted',
    );
    expect(duplicate?.panelId).toBe('fdc3:free');
    expect(duplicate?.descriptor.instanceId).toBe('free');
  });

  it('refuses an invalid descriptor instead of duplicating it', () => {
    expect(
      duplicateFdc3Descriptor(
        { ...ORIGINAL, url: 'http://insecure.example/app' },
        () => false,
      ),
    ).toBeNull();
  });
});
