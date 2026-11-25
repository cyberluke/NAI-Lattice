import { describe, expect, it } from 'vitest';
import { parseGlobalQuery } from '../src/search/query';

describe('global query parser', () => {
  it('maps supported fields and free text to the server query contract', () => {
    expect(parseGlobalQuery('component:"nai-os" AND level:ERROR')).toEqual({
      text: '',
      component: 'nai-os',
      trace: '',
      level: 'error',
      error: null,
    });
    expect(parseGlobalQuery('trace:"trace-42" "connection reset"')).toEqual({
      text: 'connection reset',
      component: '',
      trace: 'trace-42',
      level: '',
      error: null,
    });
  });

  it('rejects unsupported operators and fields instead of faking a language', () => {
    expect(parseGlobalQuery('component:"nai-os" OR level:ERROR').error).toContain('OR');
    expect(parseGlobalQuery('operation:"window.activate"').error).toContain('Unsupported field');
    expect(parseGlobalQuery('level:VERBOSE').error).toContain('Unknown level');
    expect(parseGlobalQuery('component:').error).toContain('needs a value');
    expect(parseGlobalQuery('   ').error).toContain('Enter a query');
  });
});
