import {runtime} from '../../../apps/coordinator/src/config.ts';

export const server = process.env.TESTINGAGENT_SERVER || 'http://127.0.0.1:18401';

export async function adminApi(url: string, body?: unknown, method?: string, timeoutMs = 20000) {
  const r = await fetch(server + '/api/v1' + url, {
    method: method || (body === undefined ? 'GET' : 'POST'),
    headers: {Authorization: 'Bearer ' + runtime.adminToken, ...(body === undefined ? {} : {'Content-Type': 'application/json'})},
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const result: any = await r.json();
  if (!r.ok) throw Error(result.error || 'API ' + r.status);
  return result;
}

export const show = (value: unknown) => console.log(JSON.stringify(value, null, 2));

export async function waitReady() {
  for (let i = 0; i < 120; i++) {
    try {
      if ((await fetch(server + '/health', {signal: AbortSignal.timeout(1000)})).ok) return;
    } catch {}
    await new Promise(r => setTimeout(r, 500));
  }
  throw Error('Coordinator not ready; inspect .state/logs/coordinator.log');
}

export async function waitJob(id: string) {
  for (let i = 0; i < 900; i++) {
    const job = await adminApi('/jobs/' + id);
    if (!['queued', 'running'].includes(job.status)) {
      show(job);
      if (job.status !== 'passed') process.exitCode = 1;
      return job;
    }
    await new Promise(r => setTimeout(r, 1000));
  }
  throw Error('Run still active after CLI wait limit; inspect its durable status');
}

export async function projectByName(name: string) {
  const p = (await adminApi('/projects')).find((p: any) => p.name === name || p.id === name);
  if (!p) throw Error('Unknown project ' + name);
  return p;
}
