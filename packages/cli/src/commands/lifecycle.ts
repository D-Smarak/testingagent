import fs from 'node:fs';
import path from 'node:path';
import type {Command} from 'commander';
import {root, state, secretDir, privateJson, runtime} from '../../../../apps/coordinator/src/config.ts';
import {run, adb, sdk} from '../../../worker/src/runtime.ts';
import {availableMemoryBytes} from '../../../worker/src/platform/memory.ts';
import {ENGINE_REGISTRY} from '../../../worker/src/engines/index.ts';
import {adminApi, server, show, waitReady} from '../api.ts';
import {checked, start, startPilotWeb, stop} from '../processes.ts';

export async function join(name = 'fedora-local') {
  await waitReady();
  const pair = await adminApi('/pairing', {});
  const r = await fetch(server + '/api/v1/worker/join', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({code: pair.code, name, capabilities: {engines: Object.keys(ENGINE_REGISTRY), platform: process.platform}})});
  const result: any = await r.json();
  if (!r.ok) throw Error(result.error);
  privateJson('worker.json', {...result, server});
  console.log('Worker paired; credential saved privately');
}

export function register(program: Command) {
  program.command('auth').description('Display the local admin token for intentional interactive login').action(() => console.log(runtime.adminToken));

  program.command('doctor').option('--json').option('--no-android', 'Skip Android discovery').action(async opts => {
    const checks: any[] = [];
    for (const [name, cmd, args] of [
      ['podman', 'podman', ['info', '--format', '{{.Host.Security.Rootless}}']],
      ['adb', adb, ['devices', '-l']],
      ['node', process.execPath, ['--version']],
      ['java', path.join(root, '.tools/jdk17/bin/java'), ['-version']],
    ] as [string, string, string[]][]) {
      if (name === 'adb' && opts.android === false) continue;
      try {
        const r = await run(cmd, args, {timeout: 10000});
        checks.push({name, available: r.code === 0, detail: (r.stdout + r.stderr).slice(0, 500)});
      } catch (e) {
        checks.push({name, available: false, detail: String(e)});
      }
    }
    try {
      const {providerKey} = await import('../../../../apps/coordinator/src/models.ts');
      const value = await providerKey();
      checks.push({name: 'openrouter-key', available: typeof value === 'string' && value.startsWith('sk-'), detail: 'Retrieved through scoped OpenBao access; value never displayed'});
    } catch {
      checks.push({name: 'openrouter-key', available: false, detail: 'Import .secrets/openrouter.key with testingagent up'});
    }
    try {
      const {providerKey} = await import('../../../../apps/coordinator/src/models.ts');
      const value = await providerKey('aistudio');
      checks.push({name: 'gemini-key', optional: true, available: typeof value === 'string' && /^(AIza|AQ\.)/.test(value), detail: 'Second free provider; retrieved through scoped OpenBao access; value never displayed'});
    } catch {
      checks.push({name: 'gemini-key', optional: true, available: false, detail: 'Optional: place .secrets/gemini.key and run testingagent up to enable Google AI Studio free tier'});
    }
    try {
      const {providerKey} = await import('../../../../apps/coordinator/src/models.ts');
      const value = await providerKey('explabs');
      checks.push({name: 'explabs-key', optional: true, available: typeof value === 'string' && value.startsWith('xpl_'), detail: 'Third free provider (Experiential Labs); retrieved through scoped OpenBao access; value never displayed'});
    } catch {
      checks.push({name: 'explabs-key', optional: true, available: false, detail: 'Optional: run python3 -B scripts/set-provider-key.py explabs to enable Experiential Labs free tier'});
    }
    if (opts.android !== false) {
      const attached = await run(adb, ['devices'], {timeout: 5000});
      checks.push({name: 'authorized-android', available: attached.stdout.split('\n').some(l => /\sdevice$/.test(l)), detail: 'Authorize the USB device before mobile acceptance'});
    }
    const available = availableMemoryBytes();
    checks.push({name: 'memory', available: available > 512 * 1024 ** 2, detail: Math.round(available / 1024 ** 2) + ' MiB available'});
    const disk = fs.statfsSync(root);
    checks.push({name: 'disk', available: disk.bavail * disk.bsize > 5 * 1024 ** 3, detail: Math.round((disk.bavail * disk.bsize) / 1024 ** 3) + ' GiB available'});
    for (const name of ['maestro', 'rclone', 'restic', 'sops', 'age', 'gitleaks', 'k6', 'scrcpy']) checks.push({name, available: fs.existsSync(path.join(root, '.tools/bin', name))});
    try {
      checks.push({name: 'coordinator', available: (await fetch(server + '/health')).ok});
    } catch {
      checks.push({name: 'coordinator', available: false});
    }
    try {
      const metrics = await (await fetch(server + '/metrics')).text();
      const ttl = Number(metrics.match(/^testingagent_bao_token_ttl_seconds (\d+)$/m)?.[1]);
      if (Number.isFinite(ttl)) checks.push({name: 'openbao-token-ttl', available: ttl > 48 * 3600, detail: Math.round(ttl / 3600) + ' h remaining'});
      const sealed = metrics.match(/^testingagent_bao_sealed (\d)$/m)?.[1];
      if (sealed !== undefined) checks.push({name: 'openbao-unsealed', available: sealed === '0', detail: sealed === '0' ? 'unsealed' : 'OpenBao is sealed; run testingagent up to unseal'});
    } catch {}
    show({root, sdk, checks});
    if (checks.some(c => !c.available && !c.optional)) process.exitCode = 1;
    const {db} = await import('../../../../apps/coordinator/src/db.ts');
    await db.end();
  });

  program.command('bootstrap').action(async () => {
    await checked('bash', [path.join(root, 'scripts/bootstrap')], 1800000);
  });

  program.command('up').option('--profile <name>', 'core, metrics, telemetry, sharing, resilience, health (Gatus only), mail-test (Mailpit only) or all', 'core').action(async ({profile}) => {
    if (profile === 'core' || profile === 'all') {
      await checked('python3', ['scripts/pilots.py']);
      await checked('python3', ['scripts/infra.py', 'core']);
      await checked('python3', ['scripts/init-secrets.py']);
      await checked('python3', ['scripts/infra.py', 'app'], 600000);
      await waitReady();
      fs.writeFileSync(path.join(state, 'model-roles.json'), JSON.stringify(await adminApi('/settings/models'), null, 2));
      if (!fs.existsSync(path.join(secretDir, 'worker.json'))) await join();
      start('worker', 'packages/worker/src/index.ts');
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
