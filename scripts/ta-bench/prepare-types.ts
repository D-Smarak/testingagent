import fs from 'node:fs';
import type {Server} from 'node:http';
import path from 'node:path';
import {adminApi} from '../../packages/cli/src/api.ts';
import {root, state} from '../../packages/cli/src/paths.ts';
import {projectV2Schema} from '../../packages/contracts/src/index.ts';

export const fixture = path.join(root, 'fixtures/ta-bench-shop');
export const VARIANTS = ['planted', 'clean'] as const;
export type BenchVariant = typeof VARIANTS[number];

export function plantedProject() {
  const project = projectV2Schema.parse(JSON.parse(fs.readFileSync(path.join(root, 'targets/ta-bench-shop/project.json'), 'utf8')));
  const bench = project.bench;
  if (bench?.variant !== 'planted') throw Error('Expected the bench shop to declare its planted defects');
  return {...project, bench};
}

export async function prepareTypes(signal?: AbortSignal) {
  signal?.throwIfAborted();
  const planted = plantedProject();
  const clean = structuredClone(planted);
  clean.name += '-clean';
  clean.environments[0].origin = 'http://127.0.0.1:18491';
  const mailbox = clean.environments[0].fixtures?.mailbox;
  if (mailbox) mailbox.mailpit = clean.environments[0].origin;
  clean.repos[0].path = 'clean/code';
  const manifest = {planted, clean: {...clean, bench: {variant: 'clean', twinOf: planted.name}}};
  const benchDir = path.join(state, 'bench');

  const status = await adminApi('/overview');
  signal?.throwIfAborted();
  if (!status.workers?.some((w: any) => !w.revoked && w.capabilities?.workspaces?.includes('ta-bench') && Date.now() - new Date(w.last_seen).getTime() < 120_000)) {
    fs.mkdirSync(benchDir, {recursive: true});
    throw Error(`No running worker knows the workspace "ta-bench". Once: bin/testingagent worker configure --workspace ta-bench=${benchDir}, then "down" and "up"`);
  }

  const {start} = await import(path.join(fixture, 'server.mjs'));
  const {buildCode} = await import(path.join(fixture, 'code.mjs'));
  const {ACCOUNTS} = await import(path.join(fixture, 'features.mjs'));
  const servers: Server[] = [];
  const close = () => Promise.all(servers.map(server => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  })));
  try {
    // Bind both ports before changing the shared workspace or projects.
    for (const variant of VARIANTS) {
      signal?.throwIfAborted();
      const address = manifest[variant].environments[0].origin;
      const {hostname, port} = new URL(address);
      try {
        servers.push((await start(Number(port), hostname, {defects: variant === 'planted' ? 'all' : 'none'})).server);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
          throw Error(`Bench shop ${manifest[variant].name} cannot listen at ${address}: port ${port} is already in use`, {cause: error});
        }
        throw error;
      }
    }

    const shops = new Map<BenchVariant, {id: string; name: string; address: string}>();
    for (const variant of VARIANTS) {
      signal?.throwIfAborted();
      const project = manifest[variant];
      buildCode(path.join(benchDir, variant, 'code'), variant, {nodeModules: path.join(root, 'node_modules')});
      const {id} = await adminApi('/projects', project);
      shops.set(variant, {id, name: project.name, address: project.environments[0].origin});
    }
    const people: Record<string, string> = {userA: 'alice', userB: 'bob', admin: 'admin', bruteforce: 'lockme'};
    for (const [role, ref] of Object.entries(planted.environments[0].accounts ?? {})) {
      signal?.throwIfAborted();
      const email = people[role] + '@shop.test';
      await adminApi('/secrets/' + ref.replace(/^bao:/, ''), {email, password: ACCOUNTS[email].password}, 'PUT');
    }
    signal?.throwIfAborted();
    return {planted, shops, close};
  } catch (error) {
    await close();
    throw error;
  }
}
