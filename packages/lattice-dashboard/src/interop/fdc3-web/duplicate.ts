/**
 * Duplication rule for approved FDC3 application panels.
 *
 * A duplicate is a distinct logical application instance. It keeps the
 * approved directory identity (appId, title, URL, origin) but receives a new
 * instance id and therefore its own frame, MessagePort, channel membership and
 * intent registrations. It never copies the original connection state.
 */

import { isApprovedFdc3App, newFdc3InstanceId, type ApprovedFdc3App } from './identity';

export interface DuplicatedFdc3Panel {
  panelId: string;
  descriptor: ApprovedFdc3App;
}

export const MAX_DUPLICATE_ID_ATTEMPTS = 16;

export function duplicateFdc3Descriptor(
  descriptor: ApprovedFdc3App,
  isPanelIdTaken: (panelId: string) => boolean,
  createId: () => string = newFdc3InstanceId,
): DuplicatedFdc3Panel | null {
  if (!isApprovedFdc3App(descriptor)) return null;
  for (let attempt = 0; attempt < MAX_DUPLICATE_ID_ATTEMPTS; attempt += 1) {
    const instanceId = createId();
    const panelId = `fdc3:${instanceId}`;
    if (isPanelIdTaken(panelId)) continue;
    return {
      panelId,
      descriptor: { ...descriptor, instanceId },
    };
  }
  return null;
}
