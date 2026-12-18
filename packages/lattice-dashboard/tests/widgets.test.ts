import { describe, expect, it, vi } from 'vitest';
import {
  MODULE_MANIFEST_SCHEMA,
  MODULE_THEME_CONTRACT,
  validateManifest,
} from '../src/extensions/manifest';
import {
  WidgetPublishError,
  publishWidgetValues,
  validateWidgetPublish,
} from '../src/extensions/widgets';

function baseManifest(overrides: Record<string, unknown> = {}) {
  return {
    schema: MODULE_MANIFEST_SCHEMA,
    id: 'nai.test.runtime',
    name: 'Runtime test',
    description: 'test module',
    version: '1.0.0',
    vendor: { id: 'nai', name: 'NAI' },
    product: 'NAI OS',
    minLatticeVersion: '0.1.0',
    entry: 'index.html',
    integrity: { algorithm: 'sha256', files: { 'index.html': 'a'.repeat(64) } },
    themeContract: MODULE_THEME_CONTRACT,
    minSize: { width: 320, height: 220 },
    lifecycle: { activation: 'lazy' },
    fdc3: { contexts: { publishes: [], subscribes: [] }, intents: { raises: [], handles: [] } },
    ...overrides,
  };
}

function widget(overrides: Record<string, unknown> = {}) {
  return {
    id: 'nai.test.runtime.status',
    title: 'Runtime',
    description: 'Runtime status',
    category: 'inference',
    presentation: ['status', 'metric'],
    channels: ['nai.test.status', 'nai.test.load'],
    primaryChannel: 'nai.test.status',
    sizing: { minWidth: 48, preferredWidth: 96, priority: 60, collapsible: true },
    ...overrides,
  };
}

describe('widget declarations', () => {
  it('accepts a namespaced declaration with the publish capability', () => {
    const result = validateManifest(
      baseManifest({
        capabilities: ['widgets.publish'],
        widgets: [widget()],
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.widgets).toHaveLength(1);
    expect(result.manifest.widgets?.[0].primaryChannel).toBe('nai.test.status');
    expect(result.manifest.widgets?.[0].provider).toBe('nai.test.runtime');
    expect(result.manifest.widgets?.[0].actions[0].kind).toBe('open-dashboard');
  });

  it('requires widgets.publish and a module namespace', () => {
    const withoutCapability = validateManifest(
      baseManifest({ capabilities: [], widgets: [widget()] }),
    );
    expect(withoutCapability.ok).toBe(false);
    if (!withoutCapability.ok) {
      expect(withoutCapability.errors.join(' ')).toContain('widgets.publish');
    }

    const foreign = validateManifest(
      baseManifest({
        capabilities: ['widgets.publish'],
        widgets: [widget({ id: 'nai.other.status' })],
      }),
    );
    expect(foreign.ok).toBe(false);
    if (!foreign.ok) {
      expect(foreign.errors.join(' ')).toContain('namespaced');
    }
  });

  it('rejects unknown presentation modes and undeclared primary channels', () => {
    const presentation = validateManifest(
      baseManifest({
        capabilities: ['widgets.publish'],
        widgets: [widget({ presentation: ['hologram'] })],
      }),
    );
    expect(presentation.ok).toBe(false);

    const primary = validateManifest(
      baseManifest({
        capabilities: ['widgets.publish'],
        widgets: [widget({ primaryChannel: 'nai.test.other' })],
      }),
    );
    expect(primary.ok).toBe(false);
  });
});

describe('widget value publishing', () => {
  const manifest = (() => {
    const result = validateManifest(
      baseManifest({ capabilities: ['widgets.publish'], widgets: [widget()] }),
    );
    if (!result.ok) throw new Error('test manifest must be valid');
    return result.manifest;
  })();

  it('accepts typed scalar and string-array channel values', () => {
    const parsed = validateWidgetPublish(
      {
        widgetId: 'nai.test.runtime.status',
        state: 'measured',
        label: 'ready',
        channels: {
          'nai.test.status': 'ready',
          'nai.test.load': { value: 12.5, unit: '%', state: 'measured' },
        },
        messages: ['runtime ready'],
        ttlMs: 5_000,
      },
      manifest,
    );
    expect(parsed.label).toBe('ready');
    expect(parsed.channels['nai.test.status']).toBe('ready');
    expect(parsed.channels['nai.test.load']).toEqual({
      value: 12.5,
      unit: '%',
      state: 'measured',
    });
    expect(parsed.messages).toEqual(['runtime ready']);
    expect(parsed.ttlMs).toBe(5_000);
  });

  it('rejects undeclared channels before reaching the host', () => {
    expect(() =>
      validateWidgetPublish(
        {
          widgetId: 'nai.test.runtime.status',
          channels: { 'nai.test.secret': 1 },
        },
        manifest,
      ),
    ).toThrow(WidgetPublishError);
  });

  it('posts the validated module id and value object to the host', async () => {
    const mock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        published: true,
        widgetId: 'nai.test.runtime.status',
        expiresAtUnixMs: 1234,
      }),
    }));
    const result = await publishWidgetValues(
      manifest.id,
      {
        widgetId: 'nai.test.runtime.status',
        channels: { 'nai.test.status': 'ready' },
        ttlMs: 5_000,
      },
      mock as unknown as typeof fetch,
    );
    expect(result.published).toBe(true);
    const call = mock.mock.calls[0] as unknown as [string, { body: string; method: string }];
    expect(call[0]).toBe('/lattice/api/widgets/publish');
    expect(call[1].method).toBe('POST');
    const body = JSON.parse(call[1].body) as Record<string, unknown>;
    expect(body['moduleId']).toBe('nai.test.runtime');
    expect(body['widgetId']).toBe('nai.test.runtime.status');
  });
});
