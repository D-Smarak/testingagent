import type {Client} from './night-campaign.ts';

/** Freshness window for a device row's `last_seen` (the worker heartbeat runs every 15 s). */
export const DEVICE_FRESH_MS = 120_000;
/**
 * A device row of `GET /api/v1/devices` (what `testingagent device list` shows) is connected when its worker last
 * reported it as `info.status: connected` and that report (`last_seen`) is fresh. Unknown device = not connected.
 */
export function deviceConnected(rows: any[], device: string, nowMs: number): boolean {
  const row = (Array.isArray(rows) ? rows : []).find(r => r?.id === device);
  if (!row || row.info?.status !== 'connected') return false;
  const seen = Date.parse(row.last_seen ?? row.lastSeen ?? '');
  return Number.isFinite(seen) && nowMs - seen <= DEVICE_FRESH_MS;
}

/** The real coordinator client: the CLI's own `adminApi` (token from TESTINGAGENT_ADMIN_TOKEN or the CLI auth file, base URL from TESTINGAGENT_SERVER). */
export async function realClient(): Promise<Client & {projectId(name: string): Promise<string>; listDevices(): Promise<any[]>}> {
  const {adminApi, projectByName} = await import('../../packages/cli/src/api.ts');
  return {
    listDevices: () => adminApi('/devices'),
    projectId: async name => (await projectByName(name)).id,
    createJob: body => adminApi('/jobs', body),
    getJob: id => adminApi('/jobs/' + encodeURIComponent(id)),
    cancelJob: async id => { await adminApi('/jobs/' + encodeURIComponent(id) + '/cancel', {}); },
  };
}

/** Dry-run client: no HTTP at all. A job passes after `jobMs` (every 7th is blocked with a simulated class); cancels are recorded. */
export class SimClient implements Client {
  calls: {op: 'create' | 'cancel'; id: string; body?: any}[] = [];
  private jobs = new Map<string, {start: number; status: string; n: number}>();
  private n = 0;
  constructor(private now: () => number, private jobMs: number) {}
  async createJob(body: Record<string, unknown>) {
    const id = `dry-${++this.n}`;
    this.jobs.set(id, {start: this.now(), status: 'running', n: this.n});
    this.calls.push({op: 'create', id, body});
    return {id};
  }
  async getJob(id: string) {
    const j = this.jobs.get(id);
    if (!j) throw Error('Unknown job');
    if (j.status === 'running' && this.now() - j.start >= this.jobMs) j.status = j.n % 7 === 0 ? 'blocked' : 'passed';
    return {id, status: j.status, updated_at: j.status, ...(j.status === 'blocked' ? {result: {status: 'blocked', details: {errorClass: 'sim-blocked'}}} : {})};
  }
  async cancelJob(id: string) {
    const j = this.jobs.get(id);
    if (j && j.status === 'running') j.status = 'cancelled';
    this.calls.push({op: 'cancel', id});
  }
}
