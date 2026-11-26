import { describe, expect, it, vi } from 'vitest';
import type { Channel, Context, DesktopAgent, Listener } from '@finos/fdc3';
import { EXTERNAL_STANDARD_INTENTS, Fdc3Adapter, LATTICE_APP_CHANNEL } from '../src/interop/adapter';

function listener(): Listener {
  return { unsubscribe: vi.fn() } as unknown as Listener;
}

class FakeChannel {
  readonly id: string;
  readonly type = 'app' as const;
  broadcasts: Array<{ context: Context; metadata?: unknown }> = [];
  contextHandlers: Array<(context: Context, metadata?: unknown) => void> = [];
  contextTypes: Array<string | null> = [];

  constructor(id: string) {
    this.id = id;
  }

  async broadcast(context: Context, metadata?: unknown): Promise<void> {
    this.broadcasts.push({ context, metadata });
  }

  async addContextListener(
    type: string | null,
    handler: (context: Context, metadata?: unknown) => void,
  ): Promise<Listener> {
    this.contextTypes.push(type);
    this.contextHandlers.push(handler);
    return listener();
  }

  async getCurrentContext(): Promise<Context | null> {
    return null;
  }
}

class EcosystemAgent {
  broadcasts: Array<{ context: Context; metadata?: unknown }> = [];
  contextHandlers: Array<(context: Context, metadata?: unknown) => void> = [];
  intentHandlers = new Map<string, Array<(context: Context, metadata?: unknown) => void>>();
  channel = new FakeChannel(LATTICE_APP_CHANNEL);
  opened: Array<{ appId: string; instanceId?: string }> = [];
  raised: Array<{ intent: string; context: Context; appId?: string; metadata?: unknown }> = [];
  userChannels = [
    { id: 'red', displayMetadata: { name: 'Red' } },
    { id: 'blue' },
  ];
  joined: string | null = null;

  async broadcast(context: Context, metadata?: unknown): Promise<void> {
    this.broadcasts.push({ context, metadata });
  }

  async addContextListener(
    _type: string | null,
    handler: (context: Context, metadata?: unknown) => void,
  ): Promise<Listener> {
    this.contextHandlers.push(handler);
    return listener();
  }

  async addIntentListener(
    intent: string,
    handler: (context: Context, metadata?: unknown) => void,
  ): Promise<Listener> {
    const list = this.intentHandlers.get(intent) ?? [];
    list.push(handler);
    this.intentHandlers.set(intent, list);
    return listener();
  }

  async getOrCreateChannel(): Promise<Channel> {
    return this.channel as unknown as Channel;
  }

  async getInfo(): Promise<{ name: string }> {
    return { name: 'Ecosystem Agent' };
  }

  async open(
    app: { appId: string; instanceId?: string },
    _context?: Context | null,
    _metadata?: unknown,
  ): Promise<{ appId: string; instanceId: string }> {
    this.opened.push(app);
    return { appId: app.appId, instanceId: 'opened@1' };
  }

  async raiseIntent(
    intent: string,
    context: Context,
    app?: { appId: string },
    _newInstance?: boolean,
    metadata?: unknown,
  ): Promise<unknown> {
    this.raised.push({
      intent,
      context,
      ...(app !== undefined ? { appId: app.appId } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
    });
    return {
      source: { appId: 'external.chart', instanceId: 'external.chart@1' },
      intent,
      getResult: async () => undefined,
      getResultMetadata: async () => ({
        source: { appId: 'external.chart' },
        timestamp: new Date('2026-11-26T00:00:00.000Z'),
        traceId: 'result-trace',
      }),
    };
  }

  async getUserChannels(): Promise<Channel[]> {
    return this.userChannels as unknown as Channel[];
  }

  async joinUserChannel(channelId: string): Promise<void> {
    this.joined = channelId;
  }

  async leaveCurrentChannel(): Promise<void> {
    this.joined = null;
  }
}

function instrument(): Context {
  return { type: 'fdc3.instrument', id: { ticker: 'AAPL' }, name: 'Apple' } as Context;
}

describe('Fdc3Adapter ecosystem operations', () => {
  it('receives standard market intents and maps external metadata', async () => {
    const fake = new EcosystemAgent();
    const adapter = new Fdc3Adapter({ agent: fake as unknown as DesktopAgent });
    await adapter.connect();
    expect(adapter.status.value).toBe('ready');
    expect(adapter.channel.value).toBe(LATTICE_APP_CHANNEL);
    for (const intent of EXTERNAL_STANDARD_INTENTS) {
      expect(fake.intentHandlers.has(intent)).toBe(true);
    }

    const received: Array<{ intent: string; traceId: string | null }> = [];
    adapter.onIntent((intent, _context, metadata) => {
      received.push({ intent, traceId: metadata?.traceId ?? null });
    });
    const handler = fake.intentHandlers.get('ViewChart')?.[0];
    handler?.(instrument(), {
      source: { appId: 'external.app', instanceId: 'external.app@1' },
      timestamp: new Date('2026-11-26T00:00:00.000Z'),
      traceId: 'external-trace',
    });
    expect(received).toEqual([{ intent: 'ViewChart', traceId: 'external-trace' }]);
    adapter.dispose();
  });

  it('opens an external app and raises an intent with metadata', async () => {
    const fake = new EcosystemAgent();
    const adapter = new Fdc3Adapter({ agent: fake as unknown as DesktopAgent });
    await adapter.connect();

    const opened = await adapter.openApp('trading-view-chart', instrument(), {
      traceId: 'open-trace',
    });
    expect(opened).toEqual({ appId: 'trading-view-chart', instanceId: 'opened@1' });
    expect(fake.opened).toEqual([{ appId: 'trading-view-chart' }]);

    const raised = await adapter.raiseIntent('ViewChart', instrument(), 'trading-view-chart', {
      traceId: 'raise-trace',
    });
    expect(raised).toEqual({
      source: { appId: 'external.chart', instanceId: 'external.chart@1' },
      intent: 'ViewChart',
    });
    expect(fake.raised[0]).toMatchObject({
      intent: 'ViewChart',
      appId: 'trading-view-chart',
      metadata: { traceId: 'raise-trace' },
    });
    adapter.dispose();
  });

  it('selects external user channels and broadcasts there', async () => {
    const fake = new EcosystemAgent();
    const adapter = new Fdc3Adapter({ agent: fake as unknown as DesktopAgent });
    await adapter.connect();

    const channels = await adapter.refreshUserChannels();
    expect(channels).toEqual([
      { id: 'red', name: 'Red' },
      { id: 'blue', name: null },
    ]);
    expect(await adapter.joinUserChannel('red')).toBe(true);
    expect(adapter.userChannel.value).toBe('red');
    expect(fake.joined).toBe('red');

    expect(await adapter.broadcastOnUserChannel(instrument(), { traceId: 'user-trace' })).toBe(true);
    expect(fake.broadcasts[0]).toMatchObject({
      context: { type: 'fdc3.instrument' },
      metadata: { traceId: 'user-trace' },
    });
    expect(await adapter.leaveCurrentChannel()).toBe(true);
    expect(adapter.userChannel.value).toBeNull();
    expect(fake.joined).toBeNull();
    adapter.dispose();
  });
});
