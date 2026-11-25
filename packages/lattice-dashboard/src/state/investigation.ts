import { shallowRef, type ShallowRef } from 'vue';
import type { LogLevel } from '../telemetry/types';
import type { ModuleType } from '../workspace/schema';

export interface PanelRequest {
  panel: ModuleType;
  nonce: number;
}

export interface SearchRequest {
  text: string;
  component: string;
  trace: string;
  level: LogLevel | '';
  sinceMs: number | null;
  untilMs: number | null;
  nonce: number;
}

export interface SearchStatus {
  state: 'idle' | 'running' | 'done' | 'error';
  count: number;
  truncated: boolean;
  message: string | null;
  nonce: number;
}

/**
 * Cross-panel investigation state and dock focus requests.
 *
 * Filters are explicit and removable. Panels never broadcast on receive, so
 * there is no context ping-pong.
 */
export class InvestigationStore {
  readonly trace: ShallowRef<string> = shallowRef('');
  readonly component: ShallowRef<string> = shallowRef('');
  readonly sinceMs: ShallowRef<number | null> = shallowRef(null);
  readonly panelRequest: ShallowRef<PanelRequest | null> = shallowRef(null);
  readonly searchRequest: ShallowRef<SearchRequest | null> = shallowRef(null);
  readonly searchStatus: ShallowRef<SearchStatus> = shallowRef({
    state: 'idle',
    count: 0,
    truncated: false,
    message: null,
    nonce: 0,
  });

  private nonce = 0;
  private searchNonce = 0;

  setTrace(traceId: string | null | undefined): void {
    this.trace.value = typeof traceId === 'string' ? traceId.trim() : '';
  }

  setComponent(component: string | null | undefined): void {
    this.component.value = typeof component === 'string' ? component.trim() : '';
  }

  setSince(timestampMs: number | null | undefined): void {
    this.sinceMs.value =
      typeof timestampMs === 'number' && Number.isFinite(timestampMs) && timestampMs > 0
        ? Math.trunc(timestampMs)
        : null;
  }

  requestPanel(panel: ModuleType): void {
    this.nonce += 1;
    this.panelRequest.value = { panel, nonce: this.nonce };
  }

  requestSearch(input: Omit<SearchRequest, 'nonce'>): number {
    this.searchNonce += 1;
    const request: SearchRequest = { ...input, nonce: this.searchNonce };
    this.searchRequest.value = request;
    this.searchStatus.value = {
      state: 'running',
      count: 0,
      truncated: false,
      message: null,
      nonce: request.nonce,
    };
    return request.nonce;
  }

  setSearchStatus(status: SearchStatus): void {
    this.searchStatus.value = status;
  }

  clearSearch(): void {
    this.searchRequest.value = null;
    this.searchStatus.value = {
      state: 'idle',
      count: 0,
      truncated: false,
      message: null,
      nonce: 0,
    };
  }
}
