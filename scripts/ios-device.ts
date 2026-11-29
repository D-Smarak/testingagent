#!/usr/bin/env node
import {Command, Option} from 'commander';
import {assertIOSBundleId} from '../packages/worker/src/ios/policy.ts';
import {readGrants, writeGrants, type IosDeviceKind} from '../packages/worker/src/ios/session.ts';

/** Per-device iOS grants for the companion (the iOS counterpart of `testingagent device grant`). */
const program = new Command().description('Manage per-device iOS grants for TestingAgent');
const last4 = (udid: string) => '…' + udid.replace(/-/g, '').slice(-4);

program.command('grant <udid>')
  .requiredOption('--bundle-id <id>')
  .addOption(new Option('--kind <kind>').choices(['simulator', 'physical']).makeOptionMandatory())
  .option('--note <text>')
  .action((udid: string, o: {bundleId: string; kind: IosDeviceKind; note?: string}) => {
    assertIOSBundleId(o.bundleId);
    if (!/^[A-Fa-f0-9-]{20,40}$/.test(udid)) throw Error('Invalid device UDID');
    const grants = readGrants().filter(g => !(g.udid === udid && g.bundleId === o.bundleId));
    grants.push({udid, bundleId: o.bundleId, kind: o.kind, grantedAt: new Date().toISOString(), ...(o.note ? {note: o.note.slice(0, 200)} : {})});
    writeGrants(grants);
    console.log(`granted ${o.bundleId} on ${o.kind} ${last4(udid)}`);
  });

program.command('revoke <udid>').requiredOption('--bundle-id <id>').action((udid: string, o: {bundleId: string}) => {
  writeGrants(readGrants().filter(g => !(g.udid === udid && g.bundleId === o.bundleId)));
  console.log(`revoked ${o.bundleId} on ${last4(udid)}`);
});

program.command('list').action(() => {
  for (const g of readGrants()) console.log(`${g.kind}\t${last4(g.udid)}\t${g.bundleId}\t${g.grantedAt}${g.note ? '\t' + g.note : ''}`);
});

program.parse();
