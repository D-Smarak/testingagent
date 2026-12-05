import type {Client} from './night-campaign.ts';

/** The real coordinator client: the CLI's own `adminApi` (token from TESTINGAGENT_ADMIN_TOKEN or the CLI auth file, base URL from TESTINGAGENT_SERVER). */
export async function realClient(): Promise<Client & {projectId(name: string): Promise<string>}> {
  const {adminApi, projectByName} = await import('../../packages/cli/src/api.ts');
  return {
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
