#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {Command, Option} from 'commander';
import {assertIOSBundleId, localIOSBundleIds} from '../packages/worker/src/ios/policy.ts';
import {findTool} from '../packages/worker/src/platform/tools.ts';
import {hashFile, root, run, state, under, underWorkspace} from '../packages/worker/src/runtime.ts';
import {verifyIosBuildDir, verifyPackagedIosApp} from './ios-build-verify.ts';

const program = new Command()
  .description('Build an owner-approved dev/stg Flutter iOS app from a clean local source snapshot')
  .requiredOption('--source <repo>')
  .requiredOption('--bundle-id <id>')
  .addOption(new Option('--flavor <flavor>').choices(['dev', 'stg']).makeOptionMandatory())
  .option('--flutter <path>')
  .option('--entrypoint <file>', 'Committed Dart entrypoint', 'lib/main.dart')
  .option('--physical-unsigned', 'Produce an unsigned device app');
program.parse();
const options = program.opts();

async function build() {
  const bundleId = assertIOSBundleId(options.bundleId);
  if (process.platform !== 'darwin') throw Error('Local iOS builds require a Mac with Xcode');
  if (!/^lib\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.dart$/.test(options.entrypoint)) throw Error('Entrypoint must be a Dart source under lib/');
  const source = underWorkspace(path.resolve(options.source));
  const flutter = options.flutter ? fs.realpathSync(options.flutter) :
    process.env.FLUTTER_ROOT ? path.join(process.env.FLUTTER_ROOT, 'bin/flutter') : findTool('flutter');
  if (!flutter) throw Error('Flutter missing. Configure FLUTTER_ROOT or provide --flutter.');
  fs.accessSync(flutter, fs.constants.X_OK);
  const output = path.join(state, 'ios-builds');
  fs.mkdirSync(output, {recursive: true, mode: 0o700});
  const result = fs.mkdtempSync(path.join(output, 'local-mac-'));
  const checkout = fs.mkdtempSync(path.join(result, 'checkout-'));
  try {
    const stage = await run('python3', [path.join(root, 'scripts/phase-a/stage-flutter.py'), source, checkout, bundleId, 'ios'], {timeout: 120_000});
    if (stage.code !== 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(stage.stdout.trim())) throw Error('Could not export approved Flutter inputs');
    if (!fs.existsSync(path.join(checkout, options.entrypoint))) throw Error('Entrypoint missing from committed inputs');
    const deps = await run(flutter, ['pub', 'get', '--offline', '--enforce-lockfile'], {cwd: checkout, timeout: 120_000});
    if (deps.code !== 0) throw Error('Could not hydrate locked Flutter dependencies from the local cache');
    const target = options.physicalUnsigned ? 'physical-unsigned' : 'simulator';
    const compilation = await run(flutter, ['build', 'ios', '--debug', '--no-pub',
      target === 'simulator' ? '--simulator' : '--no-codesign', '--flavor', options.flavor, '--target', options.entrypoint],
    {cwd: checkout, timeout: 900_000});
    if (compilation.code !== 0) throw Error('Flutter iOS build failed; check the Xcode scheme and local dependencies');
    const products = under(checkout, path.join(checkout, 'build', 'ios', target === 'simulator' ? 'iphonesimulator' : 'iphoneos'));
    const apps = fs.readdirSync(products, {withFileTypes: true}).filter(file => file.isDirectory() && file.name.endsWith('.app'));
    if (apps.length !== 1) throw Error('Flutter did not produce a single app bundle');
    const name = 'TestingAgent.app.zip';
    const artifact = path.join(result, name);
    const zip = await run('/usr/bin/ditto', ['-c', '-k', '--norsrc', '--keepParent', path.join(products, apps[0].name), artifact], {timeout: 120_000});
    if (zip.code !== 0) throw Error('Could not archive the built iOS app');
    verifyPackagedIosApp(artifact, bundleId, target);
    const {sha256, size} = await hashFile(artifact);
    fs.writeFileSync(path.join(result, 'build-artifact.json'), JSON.stringify({
      schemaVersion: 1,
      producer: 'local-mac',
      buildId: path.basename(result),
      flavor: options.flavor,
      bundleId,
      sourceCommit: stage.stdout.trim(),
      createdAt: new Date().toISOString(),
      files: [{name, sha256, bytes: size}],
    }, null, 2) + '\n', {mode: 0o600});
    const verification = verifyIosBuildDir(result, {base: root, allowedBundleIds: localIOSBundleIds});
    if (!verification.ok) throw Error('Build artifact verification failed: ' + verification.issues.join(', '));
    return result;
  } catch (error) {
    fs.rmSync(result, {recursive: true, force: true});
    throw error;
  } finally {
    fs.rmSync(checkout, {recursive: true, force: true});
  }
}

try {
  console.log(await build());
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
