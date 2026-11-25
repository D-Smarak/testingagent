/** Requirements are resolved by the coordinator from reviewed job and environment metadata. */
export type WorkerRequirements = {
  requiredPlatform?: 'linux' | 'darwin' | 'android' | 'ios';
  requiredWorkspace?: string;
  site?: string;
  deviceId?: string;
};

export type RoutableWorker = {
  id: string;
  platform?: string;
  workspaces?: readonly string[];
  site?: string;
  devicePlatforms?: readonly string[];
};

export type WorkerDevice = {
  id: string;
  workerId: string;
  platform: 'android' | 'ios';
  connected: boolean;
};

/** The caller supplies current, coordinator-owned device observations; this is only an eligibility check. */
export function matchesWorkerRequirements(worker: RoutableWorker, required: WorkerRequirements, device?: WorkerDevice): boolean {
  const platform = required.requiredPlatform;
  const mobilePlatform = platform === 'ios' || platform === 'android' ? platform : undefined;
  if (platform && (mobilePlatform ? !worker.devicePlatforms?.includes(mobilePlatform) : worker.platform !== platform)) return false;
  if (required.requiredWorkspace && !worker.workspaces?.includes(required.requiredWorkspace)) return false;
  if (required.site && worker.site !== required.site) return false;
  if (required.deviceId) {
    if (device?.id !== required.deviceId || device.workerId !== worker.id || !device.connected) return false;
    if (mobilePlatform && device.platform !== mobilePlatform) return false;
  }
  return true;
}
