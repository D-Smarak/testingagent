import fs from 'node:fs';
import path from 'node:path';
import type {Command} from 'commander';
import {root, state, secretDir, privateJson} from '../paths.ts';
import {run, adb, credentials, sdk} from '../../../worker/src/runtime.ts';
import {availableMemoryBytes} from '../../../worker/src/platform/memory.ts';
import {workerCapabilities, workerName} from '../../../worker/src/capabilities.ts';
import {containerCompose, containerEngine, containerEnv} from '../../../worker/src/platform/container.ts';
import {findTool, resolveJavaHome} from '../../../worker/src/platform/tools.ts';
import {adminApi, adminToken, server, show, waitReady} from '../api.ts';
import {checked, start, startPilotWeb, stop} from '../processes.ts';

export async function join(name = workerName(), endpoint = server, pairCode?: string) {
  const url = new URL(endpoint);
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))))
    throw Error('Worker enrollment requires an HTTPS origin or loopback HTTP');
  if (!pairCode) {
    await waitReady();
    pairCode = (await adminApi('/pairing', {})).code;
  }
  const r = await fetch(url.origin + '/api/v1/worker/join', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({code: pairCode, name, capabilities: workerCapabilities()}),
    signal: AbortSignal.timeout(20_000),
    redirect: 'error',
  });
  const result: any = await r.json();
  if (!r.ok) throw Error(result.error ?? 'Worker enrollment failed');
  privateJson('worker.json', {...result, server: url.origin});
  console.log('Worker paired and credential saved privately');
}

export function register(program: Command) {
  program.command('auth').description('Display the local admin token for intentional interactive login').action(() => console.log(adminToken()));

  program.command('doctor').option('--json').option('--no-android', 'Skip Android discovery')
    .option('--worker-only', 'Skip standalone stack and provider checks').action(async opts => {
      const checks: {name: string; available: boolean; optional?: boolean; detail?: string}[] = [];
      const check = async (name: string, command: string, args: string[], optional = false) => {
        const r = await run(command, args, {timeout: 10_000, env: name === 'compose' ? containerEnv() : {}}).catch(() => undefined);
        checks.push({name, available: r?.code === 0, optional, detail: name === 'node' || name === 'java' ? (r?.stdout || r?.stderr)?.slice(0, 150) : undefined});
        return r;
      };
      await check('node', process.execPath, ['--version']);
      const java = resolveJavaHome();
      if (java) await check('java', path.join(java, 'bin/java'), ['-version'], opts.workerOnly || opts.android === false);
      else checks.push({name: 'java', available: false, optional: opts.workerOnly || opts.android === false});
      if (!opts.workerOnly) {
        const engine = containerEngine();
        await check(engine, engine, ['info']);
        try {
          const [cmd, ...args] = containerCompose();
          await check('compose', cmd, [...args, 'version']);
        } catch {
          checks.push({name: 'compose', available: false});
        }
        if (fs.existsSync(path.join(secretDir, 'runtime.json'))) {
          const {providerKey} = await import('../../../../apps/coordinator/src/models.ts');
          try {
            const value = await providerKey();
            checks.push({name: 'openrouter-key', available: typeof value === 'string' && value.startsWith('sk-'), detail: 'Retrieved through scoped OpenBao access; value never displayed'});
          } catch {
            checks.push({name: 'openrouter-key', available: false, detail: 'Import .secrets/openrouter.key with testingagent up'});
          }
          try {
            const value = await providerKey('aistudio');
            checks.push({name: 'gemini-key', optional: true, available: typeof value === 'string' && /^(AIza|AQ\.)/.test(value), detail: 'Second free provider; retrieved through scoped OpenBao access; value never displayed'});
          } catch {
            checks.push({name: 'gemini-key', optional: true, available: false, detail: 'Optional: place .secrets/gemini.key and run testingagent up to enable Google AI Studio free tier'});
          }
          try {
            const value = await providerKey('explabs');
            checks.push({name: 'explabs-key', optional: true, available: typeof value === 'string' && value.startsWith('xpl_'), detail: 'Third free provider (Experiential Labs); retrieved through scoped OpenBao access; value never displayed'});
          } catch {
            checks.push({name: 'explabs-key', optional: true, available: false, detail: 'Optional: run python3 -B scripts/set-provider-key.py explabs to enable Experiential Labs free tier'});
          } finally {
            const {db} = await import('../../../../apps/coordinator/src/db.ts');
            await db.end();
          }
        }
      }
      if (opts.android !== false) {
        const attached = await check('adb', adb, ['devices'], opts.workerOnly);
        checks.push({name: 'authorized-android', available: attached?.stdout.split('\n').some(line => /\sdevice$/.test(line)) ?? false, optional: opts.workerOnly});
      }
      const available = availableMemoryBytes();
      checks.push({name: 'memory', available: available > 512 * 1024 ** 2, detail: Math.round(available / 1024 ** 2) + ' MiB available'});
      const disk = fs.statfsSync(root);
      checks.push({name: 'disk', available: disk.bavail * disk.bsize > 5 * 1024 ** 3, detail: Math.round((disk.bavail * disk.bsize) / 1024 ** 3) + ' GiB available'});
      for (const name of ['maestro', 'rclone', 'restic', 'sops', 'age', 'gitleaks', 'k6', 'scrcpy']) {
        checks.push({name, available: !!findTool(name), optional: opts.workerOnly || process.platform !== 'linux' || process.arch !== 'x64'});
      }
      const endpoint = opts.workerOnly && fs.existsSync(path.join(secretDir, 'worker.json')) ? credentials().server : server;
      const health = await fetch(endpoint + '/health', {signal: AbortSignal.timeout(5000)}).catch(() => undefined);
      checks.push({name: 'coordinator', available: health?.ok ?? false});
      if (!opts.workerOnly && health?.ok) {
        try {
          const metrics = await (await fetch(server + '/metrics', {signal: AbortSignal.timeout(5000)})).text();
          const ttl = Number(metrics.match(/^testingagent_bao_token_ttl_seconds (\d+)$/m)?.[1]);
          if (Number.isFinite(ttl)) checks.push({name: 'openbao-token-ttl', available: ttl > 48 * 3600, detail: Math.round(ttl / 3600) + ' h remaining'});
          const sealed = metrics.match(/^testingagent_bao_sealed (\d)$/m)?.[1];
          if (sealed !== undefined) checks.push({name: 'openbao-unsealed', available: sealed === '0', detail: sealed === '0' ? 'unsealed' : 'OpenBao is sealed; run testingagent up to unseal'});
        } catch {}
      }
      show({root, sdk, checks});
      if (checks.some(c => !c.available && !c.optional)) process.exitCode = 1;
    });

  program.command('bootstrap').action(async () => {
    await checked('bash', [path.join(root, 'scripts/bootstrap')], 1800000);
  });

  program.command('up').option('--profile <name>', 'core, metrics, telemetry, sharing, resilience, health (Gatus only), mail-test (Mailpit only) or all', 'core').option('--no-worker', 'Leave the worker under an external supervisor').action(async ({profile, worker}) => {
    if (profile === 'core' || profile === 'all') {
      if (server !== 'http://127.0.0.1:18401' && server !== 'http://localhost:18401') throw Error('Standalone stack requires its local coordinator');
      await checked('python3', ['scripts/pilots.py']);
      await checked('python3', ['scripts/infra.py', 'core']);
      await checked('python3', ['scripts/init-secrets.py']);
      await checked('python3', ['scripts/infra.py', 'app'], 600000);
      await waitReady();
      fs.writeFileSync(path.join(state, 'model-roles.json'), JSON.stringify(await adminApi('/settings/models'), null, 2));
      if (!fs.existsSync(path.join(secretDir, 'worker.json'))) await join();
      if (worker) start('worker', 'packages/worker/src/index.ts');
      startPilotWeb();
      console.log('Core ready: ' + server);
    }
    if (profile === 'all') {
      for (const p of ['metrics', 'telemetry']) await checked('python3', ['scripts/infra.py', p]);
    } else if (profile !== 'core') await checked('python3', ['scripts/infra.py', profile]);
  });

  program.command('down').action(async () => {
    for (const file of fs.readdirSync(state).filter(f => f.endsWith('.pid'))) await stop(file.slice(0, -4));
    await checked('python3', ['scripts/infra.py', 'down']);
  });

  program.command('backup').option('--restore-check').action(async opts => {
    await checked('python3', ['scripts/backup.py', ...(opts.restoreCheck ? ['--restore-check'] : [])], 300000);
  });

  program.command('verify').option('--scope <name>', 'all, core, integrations, web, android, soak', 'all').action(async opts => {
    await checked(path.join(root, 'node_modules/.bin/tsx'), ['scripts/verify.ts', '--scope', opts.scope], 3600000);
  });

  program.command('update-check').description('Compare pinned upstream revisions with remote HEAD without changing them').action(async () => {
    const lock = JSON.parse(fs.readFileSync(path.join(root, 'tools.lock.json'), 'utf8'));
    const entries = Object.entries(lock.tools), results: any[] = [];
    for (let i = 0; i < entries.length; i += 3) {
      results.push(
        ...(await Promise.all(
          entries.slice(i, i + 3).map(async ([name, v]: any) => {
            const r = await run('git', ['ls-remote', v.repository, 'HEAD'], {timeout: 15000});
            const latest = r.stdout.split(/\s/)[0];
            const valid = /^[a-f0-9]{40}$/.test(latest);
            return {name, revision: v.revision, latestRevision: valid ? latest : null, updateAvailable: valid ? latest !== v.revision : null, error: r.code ? r.stderr.slice(0, 200) : undefined, policy: 'Pins unchanged; re-verification required before an update'};
          }),
        )),
      );
    }
    show(results);
  });
}
