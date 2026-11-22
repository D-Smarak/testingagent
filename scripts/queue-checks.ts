import fs from 'node:fs';import path from 'node:path';import crypto from 'node:crypto';import assert from 'node:assert/strict';import {setTimeout as delay} from 'node:timers/promises';import {adminApi,server} from './admin.ts';import {localSql,reportRows} from './phase-a/report-db.ts';import {state} from '../packages/worker/src/runtime.ts';
const worker=crypto.randomUUID(),token=crypto.randomBytes(32).toString('hex'),project=crypto.randomUUID(),device='synthetic-lease-device-'+worker,jobs=[crypto.randomUUID(),crypto.randomUUID()];
const bindings={worker,project,device,name:'lease-probe-'+project,job1:jobs[0],job2:jobs[1],tokenHash:crypto.createHash('sha256').update(token).digest('hex')};
async function call(p:string,b:any){const r=await fetch(server+'/api/v1/worker/'+p,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(b)});return {status:r.status,body:await r.json() as any};}
try{localSql(`BEGIN;
 INSERT INTO projects(id,name,config) VALUES(:'project'::uuid,:'name','{"repairPolicy":"report"}');
 INSERT INTO workers(id,name,token_hash,capabilities) VALUES(:'worker'::uuid,'lease-verification',:'tokenHash','{"engines":["lease_probe"]}');
 INSERT INTO devices(id,worker_id,info) VALUES(:'device',:'worker'::uuid,'{"synthetic":true,"status":"connected"}');
 INSERT INTO jobs(id,project_id,engine,input,device_id,max_attempts,created_at)
 SELECT id,:'project'::uuid,'lease_probe','{}',:'device',2,now()+idx*interval '1 millisecond'
 FROM unnest(ARRAY[:'job1'::uuid,:'job2'::uuid]) WITH ORDINALITY AS candidates(id,idx);
 COMMIT;`,bindings);
 const concurrent=await Promise.all([call('lease',{}),call('lease',{})]);const leased=concurrent.filter(r=>r.body.job);assert.equal(leased.length,1);const first=leased[0].body.job;
 assert.equal(reportRows("SELECT count(*)::int AS count FROM resource_leases WHERE name=:'name'",{name:'device:'+device})[0].count,1);
 localSql("UPDATE jobs SET lease_until=now()-interval '1 second' WHERE id=:'job'::uuid;",{job:first.id});
 let resumed;
 for(let tries=0;tries<20&&!resumed;tries++){
   resumed=(await call('lease',{})).body.job;
   if(!resumed)await delay(1000);
 }
 assert(resumed);assert.equal(resumed.id,first.id);assert.notEqual(resumed.fence,first.fence);
 const originalBytes=Buffer.from('Original fenced attempt evidence');const sha=crypto.createHash('sha256').update(originalBytes).digest('hex');const late=await fetch(server+'/api/v1/jobs/'+first.id+'/artifacts',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/octet-stream','x-job-fence':first.fence,'x-artifact-name':'original-attempt.txt','x-artifact-mime':'text/plain','x-artifact-sha256':sha},body:originalBytes});assert.equal(late.status,200);assert.equal((await late.json() as any).status,'available');
 const stale=await call('result',{jobId:first.id,fence:first.fence,result:{status:'passed',summary:'stale must be rejected',evidence:[]}});assert.equal(stale.status,403);
 const done=await call('result',{jobId:resumed.id,fence:resumed.fence,result:{status:'passed',summary:'Synthetic lease completion',evidence:[]}});assert.equal(done.status,200);assert.equal((await call('result',{jobId:resumed.id,fence:resumed.fence,result:{status:'passed',summary:'duplicate',evidence:[]}})).status,400);
 const second=(await call('lease',{})).body.job;assert(second);await adminApi('/jobs/'+second.id+'/cancel',{});assert.equal((await call('heartbeat',{jobId:second.id,fence:second.fence})).body.jobActive,false);
 await adminApi('/workers/'+worker+'/revoke',{});assert.equal((await call('lease',{})).status,401);
 const report={status:'pass',time:new Date().toISOString(),reason:'Concurrent real HTTP leases admitted one controller; expiry generated a new fence; stale and duplicate completions were denied; cancellation and worker revocation stopped authorization',syntheticDevice:true,historicalFencedEvidenceUpload:true,physicalDisconnect:'See disconnect-check.json for the actual USB recovery exercise'};
 const out=process.env.TESTINGAGENT_REPORT_DIR ?? path.join(state,'reports');
 fs.mkdirSync(out,{recursive:true});
 fs.writeFileSync(path.join(out,'queue-checks.json'),JSON.stringify(report,null,2));console.log('Lease exclusion, fencing, reconciliation, idempotence, cancellation and revocation passed');
}finally{localSql(`BEGIN;
 DELETE FROM resource_leases WHERE job_id IN (:'job1'::uuid,:'job2'::uuid);
 DELETE FROM artifacts WHERE job_id IN (:'job1'::uuid,:'job2'::uuid);
 DELETE FROM job_events WHERE job_id IN (:'job1'::uuid,:'job2'::uuid);
 DELETE FROM jobs WHERE id IN (:'job1'::uuid,:'job2'::uuid);
 DELETE FROM devices WHERE id=:'device';
 DELETE FROM workers WHERE id=:'worker'::uuid;
 DELETE FROM projects WHERE id=:'project'::uuid;
 COMMIT;`,bindings);}
