/**
 * W11 self-care: host disk floor before a device-class Flutter job (D-33: 10 GB on mac-lab). Below the floor the job
 * ends `blocked` with errorClass `host-disk-low` and a message with the numbers. Nothing is ever deleted.
 */
import fs from 'node:fs';
import {markErrorClass} from '../shared/error-class.ts';

/** Default floor per site (GiB). Unset elsewhere = no check unless `TESTINGAGENT_MIN_FREE_DISK_GIB` is set. */
export const SITE_DISK_FLOOR_GIB: Record<string, number> = {'mac-lab': 10};

/** The floor in GiB, or undefined (no check). A valid environment value wins; an invalid one falls back to the site default. */
export function diskFloorGiB(site: string | undefined, raw?: string): number | undefined {
  const n = Number(raw);
  if (raw !== undefined && raw.trim() !== '' && Number.isFinite(n) && n > 0) return n;
  return site ? SITE_DISK_FLOOR_GIB[site] : undefined;
}

/** Refusal text when `freeBytes` is below the floor, else undefined (pure). */
export function diskFloorRefusal(freeBytes: number, floorGiB: number | undefined, dir: string): string | undefined {
  if (floorGiB === undefined) return undefined;
  const freeGiB = freeBytes / 1024 ** 3;
  if (Number.isFinite(freeGiB) && freeGiB >= floorGiB) return undefined;
  return `Host disk low: ${freeGiB.toFixed(1)} GiB free on the volume of ${dir}, ${floorGiB} GiB required (TESTINGAGENT_MIN_FREE_DISK_GIB); job not run, nothing deleted`;
}

export function freeDiskBytes(dir: string): number {
  const s = fs.statfsSync(dir);
  return Number(s.bavail) * Number(s.bsize);
}

/** Device-class Flutter jobs (mobile-explore, mobile-flow, session-mobile, …) are the ones the floor guards. */
export const diskGuardedJob = (manifest: {requires: {device?: boolean}; targetKinds: string[]}) =>
  Boolean(manifest.requires.device) && manifest.targetKinds.includes('flutter');

/** Throws an Error marked `host-disk-low` when the floor applies and free space is below it. */
export function assertHostDiskFloor(dir: string, site: string | undefined, raw: string | undefined, free: (dir: string) => number = freeDiskBytes) {
  const floor = diskFloorGiB(site, raw);
  if (floor === undefined) return;
  const refusal = diskFloorRefusal(free(dir), floor, dir);
  if (refusal) throw markErrorClass(Error(refusal), 'host-disk-low');
}
