import { describe, expect, it } from 'vitest';
import { deriveLogViewState, LOG_VIEW_STATE_META, type LogViewStateInput } from '../src/modules/log-tail/view-state';

const base: LogViewStateInput = {
  displayMode: 'live',
  paused: false,
  connection: 'live',
  lifecycleNotice: null,
  catchUp: 'idle',
};

describe('log view state', () => {
  it('maps live, paused, and query states truthfully', () => {
    expect(deriveLogViewState(base)).toBe('live');
    expect(deriveLogViewState({ ...base, paused: true })).toBe('paused');
    expect(deriveLogViewState({ ...base, displayMode: 'query' })).toBe('historical');
  });

  it('maps transport and lifecycle failures without inventing LIVE', () => {
    expect(deriveLogViewState({ ...base, connection: 'connecting' })).toBe('reconnecting');
    expect(deriveLogViewState({ ...base, connection: 'retrying' })).toBe('reconnecting');
    expect(deriveLogViewState({ ...base, connection: 'offline' })).toBe('disconnected');
    expect(deriveLogViewState({ ...base, lifecycleNotice: 'draining' })).toBe('degraded');
    expect(deriveLogViewState({ ...base, catchUp: 'incomplete' })).toBe('degraded');
  });

  it('gives every state a visible label and a relevant action', () => {
    for (const state of Object.keys(LOG_VIEW_STATE_META)) {
      const meta = LOG_VIEW_STATE_META[state as keyof typeof LOG_VIEW_STATE_META];
      expect(meta.label.length).toBeGreaterThan(0);
      expect(meta.action.length).toBeGreaterThan(0);
      expect(meta.title.length).toBeGreaterThan(0);
      expect(meta.tone).toMatch(/^(ok|warn|bad|search)$/);
    }
  });
});
