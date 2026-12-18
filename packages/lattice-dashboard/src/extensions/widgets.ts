/**
 * Toolbar widget value publishing for `nai.module.v1` extensions.
 *
 * A sandbox never renders a native toolbar item. It declares widgets in its
 * manifest and pushes bounded, typed values through this module; the fabric
 * host stores them with a short TTL and NAI OS composes them natively.
 */

import type { ExtensionManifest, ExtensionWidgetDescriptor } from './manifest';
import type { WidgetPublishParams } from './protocol';

const MAX_PUBLISH_BYTES = 32 * 1024;
const MAX_MESSAGES = 24;
const MAX_MESSAGE_CHARS = 320;
const MAX_LABEL_CHARS = 80;
const MAX_DETAIL_CHARS = 400;
const DEFAULT_TTL_MS = 15_000;
const MAX_TTL_MS = 60_000;

export class WidgetPublishError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'WidgetPublishError';
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function findWidget(
  manifest: ExtensionManifest,
  widgetId: string,
): ExtensionWidgetDescriptor | null {
  return manifest.widgets?.find((widget) => widget.id === widgetId) ?? null;
}

function scalarOrNull(value: unknown): value is string | number | boolean | null {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

/**
 * Validates a sandbox `widgets.publish` request against the module's own
 * manifest. Unknown channels, non-scalar values and oversized payloads are
 * rejected before a host request is made.
 */
export function validateWidgetPublish(
  raw: unknown,
  manifest: ExtensionManifest,
): WidgetPublishParams {
  if (!isRecord(raw)) {
    throw new WidgetPublishError('invalid_params', 'widgets.publish params must be an object');
  }
  const widgetId = raw['widgetId'];
  if (typeof widgetId !== 'string' || widgetId.length === 0 || widgetId.length > 120) {
    throw new WidgetPublishError('invalid_params', 'widgetId is required');
  }
  const widget = findWidget(manifest, widgetId);
  if (widget === null) {
    throw new WidgetPublishError(
      'capability_denied',
      `widget ${widgetId} is not declared by this module`,
    );
  }
  const channelsRaw = raw['channels'];
  if (!isRecord(channelsRaw)) {
    throw new WidgetPublishError('invalid_params', 'channels must be an object');
  }
  const channels: WidgetPublishParams['channels'] = {};
  for (const [channelId, value] of Object.entries(channelsRaw)) {
    if (!widget.channels.includes(channelId)) {
      throw new WidgetPublishError(
        'invalid_params',
        `channel ${channelId} is not declared by ${widgetId}`,
      );
    }
    if (scalarOrNull(value)) {
      channels[channelId] = value;
      continue;
    }
    if (Array.isArray(value)) {
      if (value.length > MAX_MESSAGES || value.some((item) => typeof item !== 'string')) {
        throw new WidgetPublishError(
          'invalid_params',
          `channel ${channelId} arrays must contain at most ${MAX_MESSAGES} strings`,
        );
      }
      if (value.some((item) => item.length > MAX_MESSAGE_CHARS)) {
        throw new WidgetPublishError(
          'invalid_params',
          `channel ${channelId} contains an oversized string`,
        );
      }
      channels[channelId] = value as string[];
      continue;
    }
    if (isRecord(value)) {
      if (!scalarOrNull(value['value'])) {
        throw new WidgetPublishError('invalid_params', `channel ${channelId}.value must be a scalar`);
      }
      const unit = value['unit'];
      const state = value['state'];
      const detail = value['detail'];
      if (unit !== undefined && (typeof unit !== 'string' || unit.length > 24)) {
        throw new WidgetPublishError('invalid_params', `channel ${channelId}.unit is invalid`);
      }
      if (state !== undefined && typeof state !== 'string') {
        throw new WidgetPublishError('invalid_params', `channel ${channelId}.state is invalid`);
      }
      if (detail !== undefined && (typeof detail !== 'string' || detail.length > MAX_DETAIL_CHARS)) {
        throw new WidgetPublishError('invalid_params', `channel ${channelId}.detail is invalid`);
      }
      channels[channelId] = {
        value: value['value'],
        ...(typeof unit === 'string' ? { unit } : {}),
        ...(typeof state === 'string' ? { state } : {}),
        ...(typeof detail === 'string' ? { detail } : {}),
      };
      continue;
    }
    throw new WidgetPublishError('invalid_params', `channel ${channelId} has an invalid value`);
  }
  if (Object.keys(channels).length === 0) {
    throw new WidgetPublishError('invalid_params', 'at least one channel value is required');
  }
  const label = raw['label'];
  if (label !== undefined && (typeof label !== 'string' || label.length > MAX_LABEL_CHARS)) {
    throw new WidgetPublishError('invalid_params', 'label is invalid');
  }
  const detail = raw['detail'];
  if (detail !== undefined && (typeof detail !== 'string' || detail.length > MAX_DETAIL_CHARS)) {
    throw new WidgetPublishError('invalid_params', 'detail is invalid');
  }
  const state = raw['state'];
  if (
    state !== undefined &&
    !['measured', 'estimated', 'stale', 'unavailable', 'error'].includes(String(state))
  ) {
    throw new WidgetPublishError('invalid_params', 'state is invalid');
  }
  let messages: string[] | undefined;
  if (raw['messages'] !== undefined) {
    if (
      !Array.isArray(raw['messages']) ||
      raw['messages'].length > MAX_MESSAGES ||
      raw['messages'].some(
        (item) => typeof item !== 'string' || item.length > MAX_MESSAGE_CHARS,
      )
    ) {
      throw new WidgetPublishError(
        'invalid_params',
        `messages must contain at most ${MAX_MESSAGES} bounded strings`,
      );
    }
    messages = (raw['messages'] as string[]).map((item) => item.trim()).filter(Boolean);
  }
  const ttl = raw['ttlMs'];
  if (ttl !== undefined && (typeof ttl !== 'number' || !Number.isFinite(ttl))) {
    throw new WidgetPublishError('invalid_params', 'ttlMs must be a finite number');
  }
  const result: WidgetPublishParams = {
    widgetId,
    channels,
    ...(typeof label === 'string' ? { label } : {}),
    ...(typeof detail === 'string' ? { detail } : {}),
    ...(typeof state === 'string' ? { state: state as WidgetPublishParams['state'] } : {}),
    ...(typeof raw['source'] === 'string' ? { source: raw['source'].slice(0, 120) } : {}),
    ...(typeof ttl === 'number'
      ? { ttlMs: Math.min(MAX_TTL_MS, Math.max(1_000, Math.trunc(ttl))) }
      : {}),
    ...(messages !== undefined ? { messages } : {}),
  };
  const encoded = JSON.stringify(result);
  if (encoded.length > MAX_PUBLISH_BYTES) {
    throw new WidgetPublishError('invalid_params', 'published values exceed 32 KiB');
  }
  return result;
}

/**
 * Sends validated values to the host. Same-origin only; the host verifies the
 * widget declaration and applies the TTL. This is never called for a widget the
 * module did not declare.
 */
export async function publishWidgetValues(
  moduleId: string,
  params: WidgetPublishParams,
  fetchImpl: typeof fetch = fetch,
): Promise<{ published: boolean; widgetId: string; expiresAtUnixMs: number }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetchImpl('/lattice/api/widgets/publish', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        moduleId,
        widgetId: params.widgetId,
        state: params.state,
        label: params.label,
        detail: params.detail,
        source: params.source,
        ttlMs: params.ttlMs ?? DEFAULT_TTL_MS,
        channels: params.channels,
        messages: params.messages,
      }),
      signal: controller.signal,
    });
    const body = (await response.json().catch(() => null)) as
      | { published?: boolean; widgetId?: string; expiresAtUnixMs?: number; error?: string }
      | null;
    if (!response.ok || body === null || body.published !== true) {
      throw new WidgetPublishError(
        'host_rejected',
        body?.error ?? `widget publish failed with HTTP ${response.status}`,
      );
    }
    return {
      published: true,
      widgetId: body.widgetId ?? params.widgetId,
      expiresAtUnixMs: body.expiresAtUnixMs ?? 0,
    };
  } catch (error) {
    if (error instanceof WidgetPublishError) throw error;
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new WidgetPublishError('timeout', 'widget publish timed out');
    }
    throw new WidgetPublishError(
      'unavailable',
      error instanceof Error ? error.message : 'widget publish failed',
    );
  } finally {
    clearTimeout(timer);
  }
}
