import { describe, expect, it, vi } from 'vitest';
import sdkSource from '../../lattice-extension-sdk/nai-module-sdk.v1.js?raw';
import { normalizeTickerConfig } from '../src/ticker/config';
import { toPublicConfig, type TickerPublicState } from '../src/ticker/public';

interface TickerApi {
  getState: () => TickerPublicState | null;
  phaseReference: () => { epochWallMs: number; quantumMs: number; now: () => number } | null;
  setPaused: (paused: boolean) => Promise<{ paused: boolean }>;
  refresh: () => Promise<TickerPublicState>;
  onChange: (listener: (state: TickerPublicState) => void) => () => void;
}

interface SdkWindow {
  location: { search: string };
  parent: { postMessage: (message: unknown, target: string) => void };
  NaiModule: {
    create: (options: Record<string, unknown>) => { ticker: TickerApi; info: unknown };
  };
}

function tickerState(paused = false): TickerPublicState {
  return {
    schema: 1,
    config: toPublicConfig(normalizeTickerConfig(null)),
    paused,
    reducedMotion: false,
    phase: {
      schema: 1,
      epochWallMs: Date.now() - 500,
      sharedNowMs: 500,
      quantumMs: 250,
      velocityPxPerSecond: 24,
    },
  };
}

function createHarness(): {
  sdkWindow: SdkWindow;
  posted: Array<Record<string, unknown>>;
  send: (data: Record<string, unknown>) => void;
} {
  const posted: Array<Record<string, unknown>> = [];
  const listeners = new Set<(event: unknown) => void>();
  const parent = {
    postMessage: (message: unknown) => {
      posted.push(message as Record<string, unknown>);
    },
  };
  const sdkWindow = {
    location: { search: '?naiModule=nai.test.sdk&naiInstance=nai.test.sdk@1' },
    parent,
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      if (type === 'message') listeners.add(listener);
    },
    removeEventListener: (type: string, listener: (event: unknown) => void) => {
      if (type === 'message') listeners.delete(listener);
    },
    setTimeout: () => 0,
    clearTimeout: () => {},
    NaiModule: { create: () => ({ ticker: {} as TickerApi, info: null }) },
  };
  // The IIFE takes `window` as its explicit global; execute it against a plain
  // fake window so the test never touches the real parent frame.
  const execute = new Function('window', sdkSource);
  execute(sdkWindow);
  return {
    sdkWindow: sdkWindow as unknown as SdkWindow,
    posted,
    send: (data) => {
      for (const listener of listeners) listener({ source: parent, data });
    },
  };
}

describe('public extension SDK v1 ticker surface', () => {
  it('hydrates ticker state, emits changes and exposes a wall-clock phase reference', async () => {
    const harness = createHarness();
    const onInit = vi.fn();
    const onTicker = vi.fn();
    const nai = harness.sdkWindow.NaiModule.create({
      moduleId: 'nai.test.sdk',
      instanceId: 'nai.test.sdk@1',
      applyTheme: false,
      onInit,
      onTicker,
    });
    const seen: boolean[] = [];
    const unsubscribe = nai.ticker.onChange((state) => seen.push(state.paused));
    harness.send({
      v: 1,
      kind: 'init',
      instanceId: 'nai.test.sdk@1',
      moduleId: 'nai.test.sdk',
      capabilities: ['ticker.read', 'ticker.control'],
      theme: { tokens: {} },
      ticker: tickerState(false),
    });
    await Promise.resolve();

    expect(onInit).toHaveBeenCalledTimes(1);
    expect(onTicker).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([false]);
    expect(nai.ticker.getState()?.phase.quantumMs).toBe(250);
    const reference = nai.ticker.phaseReference();
    expect(reference?.quantumMs).toBe(250);
    expect(reference?.now()).toBeGreaterThanOrEqual(500);

    harness.send({
      v: 1,
      kind: 'event',
      event: 'ticker',
      data: tickerState(true),
    });
    expect(seen).toEqual([false, true]);
    expect(nai.ticker.getState()?.paused).toBe(true);

    const pausePromise = nai.ticker.setPaused(true);
    const request = harness.posted.find(
      (message) => message['kind'] === 'request' && message['method'] === 'ticker.setPaused',
    );
    expect(request).toBeDefined();
    harness.send({
      v: 1,
      kind: 'response',
      id: request?.['id'],
      ok: true,
      result: { paused: true },
    });
    await expect(pausePromise).resolves.toEqual({ paused: true });

    // Dedicated refresh asks for a fresh state without relying on a broadcast.
    const refreshPromise = nai.ticker.refresh();
    const refresh = harness.posted.find(
      (message) => message['kind'] === 'request' && message['method'] === 'ticker.state',
    );
    harness.send({
      v: 1,
      kind: 'response',
      id: refresh?.['id'],
      ok: true,
      result: tickerState(false),
    });
    await expect(refreshPromise).resolves.toMatchObject({ schema: 1, paused: false });
    expect(seen).toEqual([false, true, false]);
    unsubscribe();
    harness.send({ v: 1, kind: 'event', event: 'ticker', data: tickerState(true) });
    expect(seen).toEqual([false, true, false]);
  });

  it('keeps ticker state null when the host does not grant ticker.read', () => {
    const harness = createHarness();
    const onTicker = vi.fn();
    const nai = harness.sdkWindow.NaiModule.create({
      moduleId: 'nai.test.sdk',
      instanceId: 'nai.test.sdk@1',
      applyTheme: false,
      onTicker,
    });
    harness.send({
      v: 1,
      kind: 'init',
      instanceId: 'nai.test.sdk@1',
      moduleId: 'nai.test.sdk',
      capabilities: [],
      theme: { tokens: {} },
    });
    expect(nai.ticker.getState()).toBeNull();
    expect(nai.ticker.phaseReference()).toBeNull();
    expect(onTicker).not.toHaveBeenCalled();
  });
});
