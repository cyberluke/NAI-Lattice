/**
 * One truthful state for the Log Tail viewport. The state is derived from the
 * actual stream/query/lifecycle inputs; it is never a decorative static label.
 */
export type LogViewState =
  | 'live'
  | 'paused'
  | 'historical'
  | 'reconnecting'
  | 'disconnected'
  | 'degraded';

export type LogViewTone = 'ok' | 'warn' | 'bad' | 'search';

export interface LogViewStateInput {
  displayMode: 'live' | 'query';
  paused: boolean;
  connection: string;
  lifecycleNotice: string | null;
  catchUp: string;
}

export interface LogViewStateMeta {
  label: string;
  action: string;
  tone: LogViewTone;
  title: string;
}

export function deriveLogViewState(input: LogViewStateInput): LogViewState {
  if (input.displayMode === 'query') return 'historical';
  if (input.paused) return 'paused';
  if (input.lifecycleNotice !== null || input.catchUp === 'incomplete') return 'degraded';
  if (input.connection === 'live') return 'live';
  if (input.connection === 'connecting' || input.connection === 'retrying') return 'reconnecting';
  return 'disconnected';
}

export const LOG_VIEW_STATE_META: Record<LogViewState, LogViewStateMeta> = {
  live: {
    label: 'LIVE',
    action: 'PAUSE',
    tone: 'ok',
    title: 'Live view: pause this viewport without stopping ingestion',
  },
  paused: {
    label: 'PAUSED',
    action: 'RESUME',
    tone: 'warn',
    title: 'View frozen: resume from the last delivered cursor',
  },
  historical: {
    label: 'HISTORICAL',
    action: 'LIVE',
    tone: 'search',
    title: 'Historical server query: choose LIVE to resume from the last live cursor',
  },
  reconnecting: {
    label: 'RECONNECTING',
    action: 'RETRY',
    tone: 'warn',
    title: 'Event stream reconnecting: retry now',
  },
  disconnected: {
    label: 'DISCONNECTED',
    action: 'RETRY',
    tone: 'bad',
    title: 'Event stream disconnected: reconnect now',
  },
  degraded: {
    label: 'DEGRADED',
    action: 'RETRY',
    tone: 'bad',
    title: 'Host lifecycle or catch-up is degraded: retry the stream',
  },
};
