import { describe, expect, it } from 'vitest';
import shellSource from '../src/shell/ShellChrome.vue?raw';

describe('canonical brand asset', () => {
  it('uses the repository logo through the canonical host route', () => {
    expect(shellSource).toContain('src="/lattice/icon"');
    expect(shellSource).not.toContain('<i></i>');
    expect(shellSource).not.toContain('.brand-mark i');
  });
});
