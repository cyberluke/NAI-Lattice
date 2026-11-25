import { describe, expect, it } from 'vitest';
import { shortenPath, splitPath } from '../src/ticker/path';

describe('filesystem path presentation', () => {
  it('keeps a recognizable root, an anchor and meaningful trailing components', () => {
    const full = 'C:\\Users\\lukes.COREI9\\AppData\\Local\\NAI\\Lattice\\runtime\\0.1.4';
    const short = shortenPath(full);
    expect(short.startsWith('C:\\Users\\')).toBe(true);
    expect(short.endsWith('Lattice\\runtime\\0.1.4')).toBe(true);
    expect(short).toContain('…');
    expect(short.length).toBeLessThan(full.length);

    const posix = shortenPath('/home/lukes/.local/share/nai/lattice/runtime/0.1.4');
    expect(posix.startsWith('/home/')).toBe(true);
    expect(posix.endsWith('lattice/runtime/0.1.4')).toBe(true);
    expect(posix).toContain('…');
  });

  it('handles UNC roots and preserves the separator', () => {
    const short = shortenPath('\\\\server\\share\\team\\nai\\lattice\\runtime\\0.1.4');
    expect(short.startsWith('\\\\server\\share\\')).toBe(true);
    expect(short.endsWith('lattice\\runtime\\0.1.4')).toBe(true);
    expect(short).toContain('…');
    expect(short).not.toContain('/');
  });

  it('does not abbreviate short paths or non-path values', () => {
    expect(shortenPath('C:\\Users\\file.txt')).toBe('C:\\Users\\file.txt');
    expect(shortenPath('observability.log.v1')).toBe('observability.log.v1');
    expect(shortenPath('')).toBe('');
  });

  it('keeps the original value untouched and is deterministic', () => {
    const value = 'C:\\Users\\lukes\\very\\long\\path\\to\\runtime\\0.1.4';
    const before = value;
    const short = shortenPath(value);
    expect(short.endsWith('runtime\\0.1.4')).toBe(true);
    expect(short).toContain('…');
    expect(short).toBe(shortenPath(value));
    expect(value).toBe(before);
  });

  it('splits roots without inventing segments', () => {
    expect(splitPath('C:\\a\\b')).toEqual({
      root: 'C:\\',
      segments: ['a', 'b'],
      separator: '\\',
    });
    expect(splitPath('/a/b')).toEqual({ root: '/', segments: ['a', 'b'], separator: '/' });
    expect(splitPath('relative/no-root')).toEqual({
      root: '',
      segments: ['relative', 'no-root'],
      separator: '/',
    });
    expect(splitPath('plain-name')).toBeNull();
  });
});
