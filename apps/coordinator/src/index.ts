import fs from 'node:fs';
import path from 'node:path';
import {config, redact, state} from './config.ts';
import {buildApp, defaultDeps} from './app.ts';
import {migrate} from './db/migrate.ts';
import {reconcile} from './db/reconcile.ts';
import {ensureBucket} from './storage.ts';
import {startBaoRenewal} from './secrets/bao.ts';
import {loadBreakers} from './models.ts';
import {sweepSessionSecrets} from './services/session-secrets.ts';
import {startScheduler} from './services/scheduler.ts';
import {startCampaignEngine} from './services/campaigns.ts';
import {startTestRuns} from './services/test-runs.ts';
import {startDigestTimer} from './services/nightly-digest.ts';

const deps = await defaultDeps();
const app = await buildApp(deps);

const applied = await migrate(deps.db);
if (applied.length) console.log('Applied database migrations: ' + applied.join(', '));
await deps.db.query("UPDATE model_usage SET status='uncertain',error=COALESCE(error,'Coordinator restarted before provider usage could be reconciled; reservation retained') WHERE status='reserved'");
for (let attempt = 0; ; attempt++) {
  try {
    await ensureBucket();
    break;
  } catch (e) {
    if (attempt >= 29) throw e;
    await new Promise(r => setTimeout(r, 1000));
  }
}
await reconcile(deps.db);
const interval = setInterval(() => {
  reconcile(deps.db).catch(e => app.log.warn(redact(String(e))));
  sweepSessionSecrets(deps.db).catch(e => app.log.warn(redact(String(e))));
}, 15000);
interval.unref();
const stopRenewal = startBaoRenewal(message => app.log.warn(message));
console.log(`Restored ${await loadBreakers(deps.db)} model cooldown/quota breaker(s)`);
const stopScheduler = startScheduler(deps.db, message => console.log(new Date().toISOString(), message));
// W10 X2.4: off unless settings.campaigns.enabled.
const stopCampaigns = startCampaignEngine(deps.db, deps.events, message => console.log(new Date().toISOString(), message));
const stopTestRuns = startTestRuns(deps.db, deps.events, message => console.log(new Date().toISOString(), message));
// W11 Y2.1: the morning digest of the staging runs, once per UTC day (settings.digest; on unless enabled=false).
const stopDigest = startDigestTimer(deps.db, message => console.log(new Date().toISOString(), message));

await app.listen({port: config.port, host: config.host});
fs.writeFileSync(path.join(state, 'coordinator.pid'), String(process.pid));
console.log(`TestingAgent coordinator listening on ${config.host}:${config.port}`);

async function close() {
  clearInterval(interval);
  stopRenewal();
  stopScheduler();
  stopCampaigns();
  stopTestRuns();
  stopDigest();
  await app.close();
  await deps.db.end();
  process.exit(0);
}
process.on('SIGTERM', close);
process.on('SIGINT', close);
