/**
 * W10 X2.4 / X5.2 — an in-memory stand-in for the coordinator's Postgres, for Tier S simulations and unit tests.
 *
 * Contabo has no isolated Postgres for tests (the only one belongs to the live control plane), so the integration
 * suite cannot run here. This class lets the **real** coordinator services (`services/campaigns.ts`,
 * `services/job-create.ts`, `services/world-graph.ts`, `routes/scenario.ts`, policy, grants, audit) run unchanged
 * against a small table store. It is deliberately narrow:
 *  - it answers only the SQL statements those services send, matched by exact shape; any other statement throws
 *    `SimDb: unhandled SQL`, so a service change fails the test loudly instead of being silently mis-simulated;
 *  - it emulates the `ta_notify_change` trigger (migration 0008): a job insert or status change publishes
 *    `job.updated`, a session command status change publishes `session.command`, on the given EventBus;
 *  - what a worker does (lease, run, complete) and what `results.ts` does (incidents from failed assertions) are
 *    explicit helper calls (`leaseJob`, `completeJob`, `recordIncident`), never hidden inside a query.
 * It is not a database: no transactions (BEGIN/COMMIT are accepted and ignored), no constraints beyond the unique keys
 * the services rely on (`ON CONFLICT ... DO NOTHING`), single-threaded by construction.
 */
import crypto from 'node:crypto';
import {ANDROID_PACKAGE_ALLOWLIST} from '../../../packages/contracts/src/android.ts';
import {D28_IOS_BUNDLE_ID} from '../../../packages/contracts/src/android.ts';

type Row = Record<string, any>;
type Result = {rows: Row[]; rowCount: number};
type Publisher = {publish(type: string, data: Record<string, unknown>): unknown};

const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const norm = (sql: string) => sql.replace(/\s+/g, ' ').trim();
const now = () => new Date();
const ok = (rows: Row[] = [], rowCount = rows.length): Result => ({rows, rowCount});

export type SimTables = {
  projects: Row[]; environments: Row[]; settings: Row[]; devices: Row[]; device_package_grants: Row[]; knowledge_items: Row[]; workers: Row[];
  jobs: Row[]; job_events: Row[]; audit_events: Row[]; incidents: Row[]; session_commands: Row[];
  campaign_policies: Row[]; campaigns: Row[]; campaign_slots: Row[]; campaign_stages: Row[];
  world_builds: Row[]; world_cells: Row[]; world_recipes: Row[];
};

export class SimCoordinatorDb {
  readonly t: SimTables = {
    projects: [], environments: [], settings: [], devices: [], device_package_grants: [], knowledge_items: [], workers: [],
    jobs: [], job_events: [], audit_events: [], incidents: [], session_commands: [],
    campaign_policies: [], campaigns: [], campaign_slots: [], campaign_stages: [],
    world_builds: [], world_cells: [], world_recipes: [],
  };
  /** Every statement shape the services sent, with a count (evidence that the real SQL paths ran). */
  readonly statements = new Map<string, number>();
  private seq = 0;
  constructor(private readonly bus?: Publisher) {}

  // ------------------------------------------------------------------------------------------------------------
  // pg.Pool surface.
  // ------------------------------------------------------------------------------------------------------------
  async connect() { return this; }
  release() {}

  async query(text: string, params: any[] = []): Promise<Result> {
    const sql = norm(text);
    for (const [re, fn] of this.handlers) {
      if (!re.test(sql)) continue;
      const key = re.source;
      this.statements.set(key, (this.statements.get(key) ?? 0) + 1);
      return fn(params.map(clone), sql);
    }
    throw new Error(`SimDb: unhandled SQL: ${sql.slice(0, 240)}`);
  }

  // ------------------------------------------------------------------------------------------------------------
  // Seeding and worker-side helpers (explicit, never hidden in a query).
  // ------------------------------------------------------------------------------------------------------------
  addProject(config: any): {projectId: string; environmentIds: Record<string, string>} {
    const projectId = crypto.randomUUID();
    this.t.projects.push({id: projectId, name: config.name, config: clone(config), schema_version: config.schemaVersion ?? 2, created_at: now()});
    const environmentIds: Record<string, string> = {};
    for (const e of config.environments ?? []) {
      // 0016 environments_kind_check.
      if (!['local', 'qa', 'staging', 'production'].includes(e.kind)) throw Error('SimDb: new row violates check constraint "environments_kind_check"');
      const id = crypto.randomUUID();
      environmentIds[e.name] = id;
      this.t.environments.push({id, project_id: projectId, name: e.name, kind: e.kind, config: clone(e)});
    }
    return {projectId, environmentIds};
  }
  addDevice(d: {id: string; workerId: string; platform?: 'android' | 'ios'; kind?: 'physical' | 'emulator' | 'simulator'; avdName?: string | null; grants?: string[]; name?: string}) {
    this.t.devices.push({id: d.id, worker_id: d.workerId, platform: d.platform ?? 'android', kind: d.kind ?? 'physical', avd_name: d.avdName ?? null,
      info: {status: 'connected', ...(d.name ? {name: d.name} : {})}, last_seen: now()});
    for (const p of d.grants ?? []) this.insertGrant(d.id, p);
  }
  /** A `workers` row: id and the capabilities it last reported (only `site` matters to the grant checks). */
  addWorker(id: string, capabilities: Record<string, unknown>) {
    this.t.workers = this.t.workers.filter(w => w.id !== id).concat([{id, capabilities: clone(capabilities)}]);
  }
  /** `device_package_grants` with the 0021 CHECK (the Android package allowlist plus the D-28 iOS bundle) and its primary key. */
  private insertGrant(deviceId: string, pkg: string) {
    if (!(ANDROID_PACKAGE_ALLOWLIST as readonly string[]).includes(pkg) && pkg !== D28_IOS_BUNDLE_ID) throw Error('SimDb: new row violates check constraint "device_package_grants_package_name_check"');
    if (!this.t.device_package_grants.some(g => g.device_id === deviceId && g.package_name === pkg)) this.t.device_package_grants.push({device_id: deviceId, package_name: pkg});
  }
  setSetting(key: string, value: unknown) { this.t.settings = this.t.settings.filter(s => s.key !== key).concat([{key, value: clone(value)}]); }

  job(id: string) { return this.t.jobs.find(j => j.id === id); }
  queuedJobs() { return this.t.jobs.filter(j => j.status === 'queued').sort((a, b) => a.seq - b.seq); }

  /** A worker lease (what `tryLease` claims): queued → running with a fresh fence. */
  leaseJob(id: string, workerId: string) {
    const j = this.job(id);
    if (!j || j.status !== 'queued') throw new Error(`SimDb: job ${id} is not queued`);
    Object.assign(j, {status: 'running', worker_id: workerId, fence: crypto.randomUUID(), attempts: (j.attempts ?? 0) + 1, lease_until: new Date(Date.now() + 90_000), updated_at: now()});
    this.notifyJob(j);
    return j;
  }
  /** A worker's result upload (what the completion route stores), terminal status included. */
  completeJob(id: string, result: {status: 'passed' | 'failed' | 'blocked'; summary: string; evidence?: unknown[]; details?: Record<string, unknown>}) {
    const j = this.job(id);
    if (!j || j.status !== 'running') throw new Error(`SimDb: job ${id} is not running`);
    Object.assign(j, {status: result.status, result: clone({evidence: [], ...result}), updated_at: now()});
    this.notifyJob(j);
    return j;
  }
  /** What `results.ts` does for a confirmed (failed-assertion) finding: one incident per fingerprint. */
  recordIncident(i: {jobId: string; projectId: string; fingerprint: string; title: string; details?: Record<string, unknown>}) {
    const existing = this.t.incidents.find(x => x.fingerprint === i.fingerprint);
    if (existing) return existing;
    const row = {id: crypto.randomUUID(), project_id: i.projectId, job_id: i.jobId, last_job_id: i.jobId, fingerprint: i.fingerprint, title: i.title, status: 'detected', details: clone(i.details ?? {}), created_at: new Date(Date.now() + this.seq++)};
    this.t.incidents.push(row);
    this.bus?.publish('incident.updated', {id: row.id, projectId: row.project_id, status: row.status});
    return row;
  }
  /** A companion session job answering one queued command (what the session engine writes back). */
  answerCommand(id: string, status: 'done' | 'failed', result: unknown) {
    const c = this.t.session_commands.find(x => x.id === id);
    if (!c) throw new Error(`SimDb: unknown session command ${id}`);
    Object.assign(c, {status, result: clone(result), updated_at: now()});
    this.bus?.publish('session.command', {id: c.id, jobId: c.job_id, status});
  }

  private notifyJob(j: Row) {
    this.bus?.publish('job.updated', {id: j.id, projectId: j.project_id, status: j.status, lane: j.lane, engine: j.engine});
  }

  // ------------------------------------------------------------------------------------------------------------
  // Statement handlers (exact shapes from the services; see the header).
  // ------------------------------------------------------------------------------------------------------------
  private readonly handlers: [RegExp, (p: any[], sql: string) => Result][] = [
    [/^(BEGIN|COMMIT|ROLLBACK)$/, () => ok()],
    [/^SELECT pg_advisory_xact_lock\(hashtext\(\$1\)\)$/, () => ok([{}])],
    [/^SELECT pg_try_advisory_lock\(\$1\) AS ok$/, () => ok([{ok: true}])],
    [/^SELECT pg_advisory_unlock\(\$1\)$/, () => ok([{}])],
    // routes/devices.ts (admin grant route).
    [/^SELECT id,kind,avd_name,platform FROM devices WHERE id=\$1$/, ([id]) =>
      ok(this.t.devices.filter(d => d.id === id).map(d => ({id: d.id, kind: d.kind, avd_name: d.avd_name, platform: d.platform})))],
    [/^INSERT INTO device_package_grants\(device_id,package_name,granted_by\) VALUES\(\$1,\$2,\$3\) ON CONFLICT DO NOTHING$/, ([id, pkg]) => {
      this.insertGrant(id, pkg);
      return ok([]);
    }],
    [/^INSERT INTO audit_events\(actor,action,subject,data\) VALUES\(\$1,\$2,\$3,\$4\)$/, ([actor, action, subject, data]) => {
      this.t.audit_events.push({actor, action, subject, data, created_at: now()});
      return ok([], 1);
    }],
    [/^SELECT value FROM settings WHERE key=\$1$/, ([key]) => ok(this.t.settings.filter(s => s.key === key).map(s => ({value: clone(s.value)})))],

    // Projects and environments.
    [/^SELECT \* FROM projects WHERE id=\$1$/, ([id]) => ok(this.t.projects.filter(p => p.id === id).map(clone))],
    [/^SELECT \* FROM environments WHERE project_id=\$1 ORDER BY name$/, ([pid]) =>
      ok(this.t.environments.filter(e => e.project_id === pid).sort((a, b) => a.name.localeCompare(b.name)).map(clone))],
    [/^SELECT name FROM environments WHERE id=\$1$/, ([id]) => ok(this.t.environments.filter(e => e.id === id).map(e => ({name: e.name})))],
    [/^SELECT e\.id, e\.name, e\.kind, e\.config, p\.name AS project_name FROM environments e JOIN projects p ON p\.id=e\.project_id WHERE e\.project_id=\$1 AND e\.name=\$2$/, ([pid, name]) =>
      ok(this.t.environments.filter(e => e.project_id === pid && e.name === name).map(e => ({id: e.id, name: e.name, kind: e.kind, config: clone(e.config), project_name: this.projectName(pid)})))],
    [/^SELECT category,term,definition,examples FROM knowledge_items WHERE project_id=\$1 AND enabled/, ([pid]) => ok(this.t.knowledge_items.filter(k => k.project_id === pid && k.enabled).map(clone))],

    // Devices and grants (services/devices.ts, services/campaigns.ts).
    [/^SELECT 1 FROM device_package_grants g JOIN devices d ON d\.id=g\.device_id WHERE g\.device_id=\$1 AND g\.package_name=\$2 AND d\.platform='android' AND \(d\.kind <> 'emulator' OR d\.avd_name LIKE 'ta-%'\)$/, ([id, pkg]) => {
      const d = this.t.devices.find(x => x.id === id);
      const hit = d && d.platform === 'android' && (d.kind !== 'emulator' || String(d.avd_name ?? '').startsWith('ta-')) && this.t.device_package_grants.some(g => g.device_id === id && g.package_name === pkg);
      return ok(hit ? [{'?column?': 1}] : []);
    }],
    [/^SELECT d\.id, d\.platform, d\.kind FROM device_package_grants g JOIN devices d ON d\.id=g\.device_id WHERE g\.device_id=\$1 AND g\.package_name=\$2 AND d\.platform='ios'$/, ([id, pkg]) => {
      const d = this.t.devices.find(x => x.id === id);
      const hit = d && d.platform === 'ios' && this.t.device_package_grants.some(g => g.device_id === id && g.package_name === pkg);
      return ok(hit ? [{id: d.id, platform: d.platform, kind: d.kind}] : []);
    }],
    // D-28 scope (services/devices.ts hasGrant, routes/devices.ts grant route): device name and owning worker's site.
    [/^SELECT d\.id, d\.platform, d\.kind, d\.info->>'name' AS name, w\.capabilities->>'site' AS site FROM device_package_grants g JOIN devices d ON d\.id=g\.device_id JOIN workers w ON w\.id=d\.worker_id WHERE g\.device_id=\$1 AND g\.package_name=\$2 AND d\.platform='ios'$/, ([id, pkg]) => {
      const d = this.t.devices.find(x => x.id === id);
      const w = d && this.t.workers.find(x => x.id === d.worker_id);
      const hit = d && w && d.platform === 'ios' && this.t.device_package_grants.some(g => g.device_id === id && g.package_name === pkg);
      return ok(hit ? [{id: d.id, platform: d.platform, kind: d.kind, name: d.info?.name ?? null, site: w.capabilities?.site ?? null}] : []);
    }],
    [/^SELECT d\.info->>'name' AS name, w\.capabilities->>'site' AS site FROM devices d JOIN workers w ON w\.id=d\.worker_id WHERE d\.id=\$1$/, ([id]) => {
      const d = this.t.devices.find(x => x.id === id);
      const w = d && this.t.workers.find(x => x.id === d.worker_id);
      return ok(d && w ? [{name: d.info?.name ?? null, site: w.capabilities?.site ?? null}] : []);
    }],
    [/^SELECT id FROM devices WHERE id=\$1 AND kind='emulator' AND COALESCE\(avd_name, ''\) NOT LIKE 'ta-%'$/, ([id]) =>
      ok(this.t.devices.filter(d => d.id === id && d.kind === 'emulator' && !String(d.avd_name ?? '').startsWith('ta-')).map(d => ({id: d.id})))],
    [/^SELECT d\.id FROM devices d JOIN device_package_grants g ON g\.device_id=d\.id AND g\.package_name=\$1 WHERE d\.info->>'status'='connected' AND d\.last_seen > now\(\) - interval '60 seconds' AND \(\$2='any' OR d\.kind=\$2\) AND \(d\.kind <> 'emulator' OR d\.avd_name LIKE 'ta-%'\) ORDER BY d\.kind='physical' DESC, d\.id LIMIT \$3$/, ([pkg, kind, n]) => {
      const rows = this.t.devices.filter(d => this.t.device_package_grants.some(g => g.device_id === d.id && g.package_name === pkg) && d.info?.status === 'connected'
        && Date.now() - new Date(d.last_seen).getTime() < 60_000 && (kind === 'any' || d.kind === kind) && (d.kind !== 'emulator' || String(d.avd_name ?? '').startsWith('ta-')))
        .sort((a, b) => Number(b.kind === 'physical') - Number(a.kind === 'physical') || a.id.localeCompare(b.id)).slice(0, n);
      return ok(rows.map(d => ({id: d.id})));
    }],

    // Jobs (services/job-create.ts, campaigns, scenario routes, auth guard).
    [/^INSERT INTO jobs\(id,project_id,engine,input,device_id,max_attempts,environment_id,target_id,scenario_id,idempotency_key,policy_snapshot,lane,schedule_run_id,parent_job_id,data_class,test_type\) VALUES\(\$1,\$2,\$3,\$4,\$5,\$6,\$7,\$8,\$9,\$10,\$11,\$12,\$13,\$14,\$15,\$16\) ON CONFLICT \(project_id,idempotency_key\) WHERE idempotency_key IS NOT NULL DO NOTHING RETURNING \*$/,
      ([id, project_id, engine, input, device_id, max_attempts, environment_id, target_id, scenario_id, idempotency_key, policy_snapshot, lane, schedule_run_id, parent_job_id, data_class, test_type]) => {
        // 0016: data_class smallint NOT NULL CHECK (data_class IN (0,1)).
        if (data_class !== 0 && data_class !== 1) throw Error('SimDb: new row violates check constraint "jobs_data_class_check" (or NOT NULL)');
        if (idempotency_key && this.t.jobs.some(j => j.project_id === project_id && j.idempotency_key === idempotency_key)) return ok([], 0);
        const row = {id, project_id, engine, input, device_id, max_attempts, environment_id, target_id, scenario_id, idempotency_key, policy_snapshot, lane, schedule_run_id, parent_job_id, data_class, test_type,
          status: 'queued', worker_id: null, fence: null, lease_until: null, attempts: 0, result: null, created_at: now(), updated_at: now(), seq: this.seq++};
        this.t.jobs.push(row);
        this.notifyJob(row);
        return ok([clone(row)]);
      }],
    // C3 data classes (services/policy.ts `evidenceDataClass`, models.ts `gatewayDataClass`). Columns as Postgres
    // returns them: `data_class` smallint (number), `kind` text, `declared` = `config->'dataClass'` (parsed jsonb, or
    // null when absent). LEFT JOIN: a job with no environment yields kind/declared null.
    [/^SELECT j\.data_class, e\.kind, e\.config->'dataClass' AS declared FROM jobs j LEFT JOIN environments e ON e\.id=j\.environment_id WHERE j\.project_id=\$1 AND \(j\.id=ANY\(\$2::uuid\[\]\) OR j\.id IN \( SELECT unnest\(ARRAY\[i\.job_id, i\.last_job_id\]\) FROM incidents i WHERE i\.project_id=\$1 AND i\.id=ANY\(\$3::uuid\[\]\)\)\)$/,
      ([pid, jobIds, incidentIds]) => {
        const viaIncidents = new Set(this.t.incidents.filter(i => i.project_id === pid && incidentIds.includes(i.id)).flatMap(i => [i.job_id, i.last_job_id]).filter(x => x != null));
        return ok(this.t.jobs.filter(j => j.project_id === pid && (jobIds.includes(j.id) || viaIncidents.has(j.id))).map(j => this.jobClassRow(j)));
      }],
    [/^SELECT j\.data_class, e\.kind, e\.config->'dataClass' AS declared FROM jobs j LEFT JOIN environments e ON e\.id=j\.environment_id WHERE j\.id=\$1$/, ([id]) =>
      ok(this.t.jobs.filter(j => j.id === id).map(j => this.jobClassRow(j)))],
    [/^SELECT \* FROM jobs WHERE project_id=\$1 AND idempotency_key=\$2$/, ([pid, key]) => ok(this.t.jobs.filter(j => j.project_id === pid && j.idempotency_key === key).map(clone))],
    [/^SELECT \* FROM jobs WHERE id=\$1$/, ([id]) => ok(this.t.jobs.filter(j => j.id === id).map(clone))],
    [/^SELECT id, status, result FROM jobs WHERE id=\$1$/, ([id]) => ok(this.t.jobs.filter(j => j.id === id).map(j => ({id: j.id, status: j.status, result: clone(j.result)})))],
    [/^SELECT id, status, result, engine FROM jobs WHERE id=\$1$/, ([id]) => ok(this.t.jobs.filter(j => j.id === id).map(j => ({id: j.id, status: j.status, result: clone(j.result), engine: j.engine})))],
    [/^SELECT status FROM jobs WHERE id=\$1$/, ([id]) => ok(this.t.jobs.filter(j => j.id === id).map(j => ({status: j.status})))],
    [/^SELECT id, parent_job_id, engine, status FROM jobs WHERE id=\$1$/, ([id]) => ok(this.t.jobs.filter(j => j.id === id).map(j => ({id: j.id, parent_job_id: j.parent_job_id, engine: j.engine, status: j.status})))],
    [/^SELECT id, project_id, engine, status, result->'details'->>'sha256' AS sha FROM jobs WHERE id=\$1$/, ([id]) =>
      ok(this.t.jobs.filter(j => j.id === id).map(j => ({id: j.id, project_id: j.project_id, engine: j.engine, status: j.status, sha: j.result?.details?.sha256 ?? null})))],
    [/^SELECT id, result->'details'->>'sha256' AS sha FROM jobs WHERE project_id=\$1 AND engine IN \('flutter-build','apk-import'\) AND status='passed'/, ([pid]) => {
      const r = this.t.jobs.filter(j => j.project_id === pid && ['flutter-build', 'apk-import'].includes(j.engine) && j.status === 'passed' && j.result?.details?.sha256
        && ['debug', 'uploaded'].includes(j.result?.details?.mode ?? 'debug')).sort((a, b) => b.seq - a.seq)[0];
      return ok(r ? [{id: r.id, sha: r.result.details.sha256}] : []);
    }],
    [/^SELECT id, engine, status, device_id, input->>'scenarioRole' AS role FROM jobs WHERE parent_job_id=\$1 AND engine = ANY\(\$2\) ORDER BY input->>'scenarioRole'$/, ([pid, engines]) =>
      ok(this.t.jobs.filter(j => j.parent_job_id === pid && engines.includes(j.engine)).sort((a, b) => String(a.input?.scenarioRole).localeCompare(String(b.input?.scenarioRole)))
        .map(j => ({id: j.id, engine: j.engine, status: j.status, device_id: j.device_id, role: j.input?.scenarioRole ?? null})))],
    [/^UPDATE jobs SET status='cancelled', updated_at=now\(\) WHERE id = ANY\(\$1::uuid\[\]\) AND status='queued'$/, ([ids]) => this.cancelQueued(ids)],
    [/^UPDATE jobs SET status='cancelled', updated_at=now\(\) WHERE id=\$1 AND status='queued'$/, ([id]) => this.cancelQueued([id])],
    [/^DELETE FROM jobs WHERE id=\$1$/, ([id]) => { const n = this.t.jobs.length; this.t.jobs = this.t.jobs.filter(j => j.id !== id); return ok([], n - this.t.jobs.length); }],
    [/^INSERT INTO job_events\(job_id,kind,data\) VALUES\(\$1,'campaign_stage',\$2\)$/, ([jobId, data]) => { this.t.job_events.push({id: this.seq++, job_id: jobId, kind: 'campaign_stage', data, created_at: now()}); return ok([], 1); }],
    [/^SELECT id FROM incidents WHERE job_id=\$1 ORDER BY created_at LIMIT 20$/, ([jobId]) =>
      ok(this.t.incidents.filter(i => i.job_id === jobId).sort((a, b) => +a.created_at - +b.created_at).slice(0, 20).map(i => ({id: i.id})))],

    // Session commands (routes/scenario.ts).
    [/^INSERT INTO session_commands\(id,job_id,seq,command\) VALUES\(\$1,\$2,\(SELECT COALESCE\(MAX\(seq\),0\)\+1 FROM session_commands WHERE job_id=\$2\),(\$3|'\{"op":"stop"\}')\)$/, (p, sql) => {
      const [id, jobId] = p;
      const command = sql.includes(`'{"op":"stop"}'`) ? {op: 'stop'} : p[2];
      const seq = Math.max(0, ...this.t.session_commands.filter(c => c.job_id === jobId).map(c => c.seq)) + 1;
      this.t.session_commands.push({id, job_id: jobId, seq, command, status: 'queued', result: null, created_at: now(), updated_at: now()});
      this.bus?.publish('session.command', {id, jobId, status: 'queued'});
      return ok([], 1);
    }],
    [/^SELECT status, result FROM session_commands WHERE id=\$1$/, ([id]) => ok(this.t.session_commands.filter(c => c.id === id).map(c => ({status: c.status, result: clone(c.result)})))],
    [/^UPDATE session_commands SET status='expired', updated_at=now\(\) WHERE id=\$1 AND status IN \('queued','running'\)$/, ([id]) => {
      const c = this.t.session_commands.find(x => x.id === id && ['queued', 'running'].includes(x.status));
      if (c) Object.assign(c, {status: 'expired', updated_at: now()});
      return ok([], c ? 1 : 0);
    }],

    // Campaigns (services/campaigns.ts).
    [/^INSERT INTO campaigns\(id,project_id,environment_id,policy_id,trigger,trigger_key,platform,build_family,build_job_id,build_sha256,arm,budget_device_minutes,slot_minutes,spec,plan,status,reason,created_by\) VALUES\(\$1,.*\$18\) ON CONFLICT\(project_id,trigger_key\) DO NOTHING RETURNING \*$/,
      ([id, project_id, environment_id, policy_id, trigger, trigger_key, platform, build_family, build_job_id, build_sha256, arm, budget_device_minutes, slot_minutes, spec, plan, status, reason, created_by]) => {
        if (this.t.campaigns.some(c => c.project_id === project_id && c.trigger_key === trigger_key)) return ok([], 0);
        const row = {id, project_id, environment_id, policy_id, trigger, trigger_key, platform, build_family, build_job_id, build_sha256, arm, budget_device_minutes, slot_minutes, spec, plan,
          status, reason, created_by, reward: null, created_at: now(), updated_at: now(), finished_at: null};
        this.t.campaigns.push(row);
        return ok([clone(row)]);
      }],
    [/^SELECT \* FROM campaigns WHERE project_id=\$1 AND trigger_key=\$2$/, ([pid, key]) => ok(this.t.campaigns.filter(c => c.project_id === pid && c.trigger_key === key).map(clone))],
    [/^SELECT \* FROM campaigns WHERE id=\$1$/, ([id]) => ok(this.t.campaigns.filter(c => c.id === id).map(clone))],
    [/^SELECT c\.\*, e\.name AS env_name, p\.name AS project_name, p\.config AS project_config FROM campaigns c JOIN environments e ON e\.id=c\.environment_id JOIN projects p ON p\.id=c\.project_id WHERE c\.id=\$1$/, ([id]) =>
      ok(this.t.campaigns.filter(c => c.id === id).map(c => ({...clone(c), env_name: this.envName(c.environment_id), project_name: this.projectName(c.project_id),
        project_config: clone(this.t.projects.find(p => p.id === c.project_id)?.config)})))],
    // campaignTick (nightly trigger and recovery of job ends no bus event delivered).
    [/^SELECT \* FROM campaign_policies WHERE enabled AND 'nightly'=ANY\(triggers\)$/, () => ok(this.t.campaign_policies.filter(p => p.enabled && p.triggers.includes('nightly')).map(clone))],
    [/^SELECT 1 FROM campaigns WHERE project_id=\$1 AND trigger_key=\$2$/, ([pid, key]) => ok(this.t.campaigns.filter(c => c.project_id === pid && c.trigger_key === key).map(() => ({'?column?': 1})))],
    [/^SELECT j\.id FROM campaign_slots s JOIN jobs j ON j\.id=s\.job_id WHERE s\.status='enqueued' AND j\.status IN \('passed','failed','blocked','cancelled','interrupted'\) UNION SELECT j\.id FROM campaign_stages st JOIN jobs j ON j\.id=st\.job_id WHERE st\.status IN \('queued','running'\) AND j\.status IN \('passed','failed','blocked','cancelled','interrupted'\) LIMIT 50$/, () => {
      const terminal = ['passed', 'failed', 'blocked', 'cancelled', 'interrupted'];
      const ids = new Set<string>();
      for (const s of this.t.campaign_slots) if (s.status === 'enqueued' && terminal.includes(this.job(s.job_id)?.status)) ids.add(s.job_id);
      for (const st of this.t.campaign_stages) if (['queued', 'running'].includes(st.status) && terminal.includes(this.job(st.job_id)?.status)) ids.add(st.job_id);
      return ok([...ids].slice(0, 50).map(id => ({id})));
    }],
    [/^SELECT id FROM campaigns WHERE status IN \('planned','running'\)$/, () => ok(this.t.campaigns.filter(c => ['planned', 'running'].includes(c.status)).map(c => ({id: c.id})))],
    [/^SELECT \* FROM campaign_policies WHERE project_id=\$1 AND enabled AND 'build-ready'=ANY\(triggers\)$/, ([pid]) =>
      ok(this.t.campaign_policies.filter(p => p.project_id === pid && p.enabled && p.triggers.includes('build-ready')).map(clone))],
    [/^UPDATE campaigns SET status='running',updated_at=now\(\) WHERE id=\$1$/, ([id]) => this.update(this.t.campaigns, c => c.id === id, {status: 'running'})],
    [/^UPDATE campaigns SET status=\$2,reward=\$3,finished_at=now\(\),updated_at=now\(\) WHERE id=\$1 AND status IN \('planned','running'\) RETURNING project_id$/, ([id, status, reward]) => {
      const c = this.t.campaigns.find(x => x.id === id && ['planned', 'running'].includes(x.status));
      if (!c) return ok([], 0);
      Object.assign(c, {status, reward, finished_at: now(), updated_at: now()});
      return ok([{project_id: c.project_id}]);
    }],
    [/^INSERT INTO campaign_slots\(id,campaign_id,ordinal,device_id,minutes,arm,partition,status\) VALUES\(\$1,\$2,\$3,\$4,\$5,\$6,\$7,'planned'\)$/, ([id, campaign_id, ordinal, device_id, minutes, arm, partition]) => {
      this.t.campaign_slots.push({id, campaign_id, ordinal, device_id, minutes, arm, partition, status: 'planned', job_id: null, reward: null, reason: null, started_at: null, finished_at: null});
      return ok([], 1);
    }],
    [/^SELECT \* FROM campaign_slots WHERE campaign_id=\$1 ORDER BY ordinal$/, ([cid]) => ok(this.t.campaign_slots.filter(s => s.campaign_id === cid).sort((a, b) => a.ordinal - b.ordinal).map(clone))],
    [/^SELECT \* FROM campaign_slots WHERE id=\$1$/, ([id]) => ok(this.t.campaign_slots.filter(s => s.id === id).map(clone))],
    [/^SELECT \* FROM campaign_slots WHERE job_id=\$1 AND status='enqueued'$/, ([jobId]) => ok(this.t.campaign_slots.filter(s => s.job_id === jobId && s.status === 'enqueued').map(clone))],
    [/^SELECT status, reward FROM campaign_slots WHERE campaign_id=\$1$/, ([cid]) => ok(this.t.campaign_slots.filter(s => s.campaign_id === cid).map(s => ({status: s.status, reward: s.reward})))],
    [/^UPDATE campaign_slots SET status='enqueued',job_id=\$2,partition=\$3,started_at=now\(\) WHERE id=\$1$/, ([id, jobId, partition]) =>
      this.update(this.t.campaign_slots, s => s.id === id, {status: 'enqueued', job_id: jobId, partition, started_at: now()})],
    [/^UPDATE campaign_slots SET status='blocked',reason=\$2,partition=\$3,finished_at=now\(\) WHERE id=\$1$/, ([id, reason, partition]) =>
      this.update(this.t.campaign_slots, s => s.id === id, {status: 'blocked', reason, partition, finished_at: now()})],
    [/^UPDATE campaign_slots SET status='blocked',reason=\$2,finished_at=now\(\) WHERE id=\$1$/, ([id, reason]) => this.update(this.t.campaign_slots, s => s.id === id, {status: 'blocked', reason, finished_at: now()})],
    [/^UPDATE campaign_slots SET status=\$2,reward=\$3,reason=\$4,finished_at=now\(\) WHERE id=\$1$/, ([id, status, reward, reason]) =>
      this.update(this.t.campaign_slots, s => s.id === id, {status, reward, reason, finished_at: now()})],
    [/^SELECT s\.\*, c\.project_id, c\.platform, c\.spec, e\.name AS env_name, e\.config AS env_config, p\.name AS project_name FROM campaign_slots s JOIN campaigns c ON c\.id=s\.campaign_id JOIN environments e ON e\.id=c\.environment_id JOIN projects p ON p\.id=c\.project_id WHERE s\.id=\$1$/, ([id]) =>
      ok(this.t.campaign_slots.filter(s => s.id === id).map(s => {
        const c = this.t.campaigns.find(x => x.id === s.campaign_id)!;
        const e = this.t.environments.find(x => x.id === c.environment_id)!;
        return {...clone(s), project_id: c.project_id, platform: c.platform, spec: clone(c.spec), env_name: e.name, env_config: clone(e.config), project_name: this.projectName(c.project_id)};
      }))],
    [/^INSERT INTO campaign_stages\(id,campaign_id,slot_id,stage,status\) VALUES\(\$1,\$2,\$3,\$4,'waiting'\) ON CONFLICT\(slot_id,stage\) DO NOTHING$/, ([id, campaign_id, slot_id, stage]) => {
      if (this.t.campaign_stages.some(s => s.slot_id === slot_id && s.stage === stage)) return ok([], 0);
      this.t.campaign_stages.push({id, campaign_id, slot_id, stage, status: 'waiting', job_id: null, output: null, reason: null, created_at: now(), updated_at: now()});
      return ok([], 1);
    }],
    [/^SELECT stage, status, COALESCE\(\(output->>'restores'\)::boolean,false\) AS restores FROM campaign_stages WHERE campaign_id=\$1$/, ([cid]) =>
      ok(this.t.campaign_stages.filter(s => s.campaign_id === cid).map(s => ({stage: s.stage, status: s.status, restores: s.output?.restores === true})))],
    [/^SELECT \* FROM campaign_stages WHERE slot_id=\$1$/, ([sid]) => ok(this.t.campaign_stages.filter(s => s.slot_id === sid).map(clone))],
    [/^SELECT \* FROM campaign_stages WHERE job_id=\$1 AND status IN \('queued','running'\)$/, ([jobId]) => ok(this.t.campaign_stages.filter(s => s.job_id === jobId && ['queued', 'running'].includes(s.status)).map(clone))],
    [/^SELECT count\(\*\) AS n FROM campaign_stages WHERE campaign_id=\$1 AND status IN \('waiting','queued','running'\)$/, ([cid]) =>
      ok([{n: String(this.t.campaign_stages.filter(s => s.campaign_id === cid && ['waiting', 'queued', 'running'].includes(s.status)).length)}])],
    [/^UPDATE campaign_stages SET status=\$2,output=\$3,reason=\$4,job_id=COALESCE\(\$5,job_id\),updated_at=now\(\) WHERE id=\$1$/, ([id, status, output, reason, jobId]) => {
      const s = this.t.campaign_stages.find(x => x.id === id);
      if (!s) return ok([], 0);
      Object.assign(s, {status, output, reason, job_id: jobId ?? s.job_id, updated_at: now()});
      return ok([], 1);
    }],
    [/^UPDATE campaign_stages SET status=\$2,output=\$3,reason=\$4,updated_at=now\(\) WHERE id=\$1$/, ([id, status, output, reason]) =>
      this.update(this.t.campaign_stages, s => s.id === id, {status, output, reason})],

    // World graph (services/world-graph.ts): builds and cells. Edges and recipes are not simulated (sim batches send none).
    [/^SELECT build_id FROM world_builds WHERE project_id=\$1 AND platform=\$2 AND build_family=\$3 FOR UPDATE$/, ([pid, pl, bf]) =>
      ok(this.t.world_builds.filter(b => b.project_id === pid && b.platform === pl && b.build_family === bf).map(b => ({build_id: b.build_id})))],
    [/^INSERT INTO world_builds\(project_id,platform,build_family,build_id\) VALUES\(\$1,\$2,\$3,\$4\)$/, ([project_id, platform, build_family, build_id]) => {
      this.t.world_builds.push({project_id, platform, build_family, build_id, previous_build_id: null, changed_at: now()});
      return ok([], 1);
    }],
    [/^UPDATE world_builds SET previous_build_id=build_id,build_id=\$4,changed_at=now\(\) WHERE project_id=\$1 AND platform=\$2 AND build_family=\$3$/, ([pid, pl, bf, buildId]) => {
      const b = this.t.world_builds.find(x => x.project_id === pid && x.platform === pl && x.build_family === bf);
      if (b) Object.assign(b, {previous_build_id: b.build_id, build_id: buildId, changed_at: now()});
      return ok([], b ? 1 : 0);
    }],
    [/^UPDATE world_cells SET stale=true WHERE project_id=\$1 AND platform=\$2 AND build_family=\$3 AND NOT stale AND last_build_id IS DISTINCT FROM \$4$/, ([pid, pl, bf, buildId]) => {
      const hit = this.t.world_cells.filter(c => c.project_id === pid && c.platform === pl && c.build_family === bf && !c.stale && c.last_build_id !== buildId);
      for (const c of hit) c.stale = true;
      return ok([], hit.length);
    }],
    [/^UPDATE world_recipes SET stale=true WHERE/, () => ok([], 0)],
    [/^SELECT \* FROM world_cells WHERE project_id=\$1 AND platform=\$2 AND build_family=\$3 AND state_id=ANY\(\$4::text\[\]\) FOR UPDATE$/, ([pid, pl, bf, ids]) =>
      ok(this.t.world_cells.filter(c => c.project_id === pid && c.platform === pl && c.build_family === bf && ids.includes(c.state_id)).map(clone))],
    [/^INSERT INTO world_cells\(project_id,platform,build_family,state_id,route,structure_key,first_seen_at,last_seen_at,visits,untried_actions,stale,last_build_id,last_job_id\) VALUES\(.*\) ON CONFLICT\(project_id,platform,build_family,state_id\) DO UPDATE SET/,
      ([project_id, platform, build_family, state_id, route, structure_key, first_seen_at, last_seen_at, visits, untried_actions, stale, last_build_id, last_job_id]) => {
        const row = {project_id, platform, build_family, state_id, route, structure_key, first_seen_at, last_seen_at, visits, untried_actions, stale, last_build_id, last_job_id};
        const i = this.t.world_cells.findIndex(c => c.project_id === project_id && c.platform === platform && c.build_family === build_family && c.state_id === state_id);
        if (i >= 0) this.t.world_cells[i] = row; else this.t.world_cells.push(row);
        return ok([], 1);
      }],
    [/^SELECT \* FROM world_cells WHERE project_id=\$1 AND platform=\$2 AND build_family=\$3 AND \(untried_actions > 0 OR stale\)$/, ([pid, pl, bf]) =>
      ok(this.t.world_cells.filter(c => c.project_id === pid && c.platform === pl && c.build_family === bf && (c.untried_actions > 0 || c.stale)).map(clone))],
  ];

  /** One row of the C3 data-class join. `data_class` has the 0016 default (0) when a seeded row omits it. */
  private jobClassRow(j: Row): Row {
    const e = this.t.environments.find(x => x.id === j.environment_id);
    const declared = e?.config?.dataClass;
    return {data_class: j.data_class ?? 0, kind: e ? e.kind : null, declared: e && declared !== undefined ? clone(declared) : null};
  }
  private projectName(id: string) { return this.t.projects.find(p => p.id === id)?.name; }
  private envName(id: string) { return this.t.environments.find(e => e.id === id)?.name; }
  private update(rows: Row[], where: (r: Row) => boolean, set: Row): Result {
    const hit = rows.filter(where);
    for (const r of hit) Object.assign(r, set, 'updated_at' in r ? {updated_at: now()} : {});
    return ok([], hit.length);
  }
  private cancelQueued(ids: string[]): Result {
    const hit = this.t.jobs.filter(j => ids.includes(j.id) && j.status === 'queued');
    for (const j of hit) { Object.assign(j, {status: 'cancelled', updated_at: now()}); this.notifyJob(j); }
    return ok([], hit.length);
  }
}
