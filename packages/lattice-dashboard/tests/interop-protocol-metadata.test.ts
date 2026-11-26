import { describe, expect, it } from 'vitest';
import { capabilityForMethod, parseModuleMessage } from '../src/extensions/protocol';

const CONTEXT = { type: 'fdc3.instrument', id: { ticker: 'AAPL' }, name: 'Apple' };

describe('extension protocol metadata pass-through', () => {
  it('accepts optional FDC3 metadata on a context message', () => {
    const parsed = parseModuleMessage({
      v: 1,
      kind: 'context',
      context: CONTEXT,
      metadata: { traceId: 'workflow-1', custom: { desk: 'equities' } },
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok && parsed.message.kind === 'context') {
      expect(parsed.message.metadata).toEqual({
        traceId: 'workflow-1',
        custom: { desk: 'equities' },
      });
    }
  });

  it('rejects a non-object metadata payload at the protocol boundary', () => {
    const parsed = parseModuleMessage({
      v: 1,
      kind: 'context',
      context: CONTEXT,
      metadata: 'not-an-object',
    });
    expect(parsed.ok).toBe(false);
  });

  it('maps clearContext to the existing broadcast capability', () => {
    expect(capabilityForMethod('fdc3.clearContext')).toBe('fdc3.broadcast');
  });
});
