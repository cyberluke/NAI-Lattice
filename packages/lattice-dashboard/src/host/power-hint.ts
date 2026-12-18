export type HostPowerMode = 'ac' | 'battery' | 'battery-saver';

let currentPowerMode: HostPowerMode = 'ac';

export function getHostPowerMode(): HostPowerMode {
  return currentPowerMode;
}

export function setHostPowerMode(mode: HostPowerMode): void {
  currentPowerMode = mode;
}

export function adaptivePollDelayMs(
  acMs: number,
  batteryMs: number,
  saverMs: number,
): number {
  if (currentPowerMode === 'battery-saver') return Math.max(acMs, saverMs);
  if (currentPowerMode === 'battery') return Math.max(acMs, batteryMs);
  return acMs;
}
