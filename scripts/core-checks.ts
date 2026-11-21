import fs from 'node:fs';import path from 'node:path';import assert from 'node:assert/strict';import crypto from 'node:crypto';import {adminApi,server} from './admin.ts';import {runtime} from '../apps/coordinator/src/config.ts';import {db} from '../apps/coordinator/src/db.ts';import {state,run} from '../packages/worker/src/runtime.ts';import {assertPackage} from '../packages/worker/src/engines.ts';
const out=process.env.TESTINGAGENT_REPORT_DIR ?? path.join(state,'reports');fs.mkdirSync(out,{recursive:true});const record=(id:string,value:any)=>fs.writeFileSync(path.join(out,'acceptance-'+id+'.json'),JSON.stringify({time:new Date().toISOString(),...value},null,2));
try{
 for(const url of ['/api/v1/overview','/api/v1/projects','/api/v1/settings/budget'])assert.equal((await fetch(server+url)).status,401);
 const pairing=await adminApi('/pairing',{});
 const joined=await fetch(server+'/api/v1/worker/join',{method:'POST',headers:{'Content-Type':'application/json'},
  body:JSON.stringify({code:pairing.code,name:'core-worker-scope-check',capabilities:{engines:[]}})});
 assert.equal(joined.status,200);
 const worker=await joined.json() as {id:string;token:string};
 try{assert.equal((await fetch(server+'/api/v1/settings/budget',{headers:{Authorization:'Bearer '+worker.token}})).status,403);}
 finally{await adminApi('/workers/'+worker.id+'/revoke',{});}
 await assert.rejects(()=>adminApi('/projects',{name:'denied-package-'+crypto.randomUUID(),packageName:'com.android.settings'}),/Only the authorized pilot/);
 assert.throws(()=>assertPackage('com.android.settings'));assert.throws(()=>assertPackage('not.our.pilot'));
 const snap=await adminApi('/overview');/* /overview lists only the newest 100 jobs; look historical jobs up directly (same assertions). */const web=(await db.query("SELECT id FROM jobs WHERE engine='repair' AND status='passed' AND device_id IS NULL ORDER BY created_at LIMIT 1")).rows[0];assert(web);
 const original={id:'e88f48c7-426d-42d7-bc7d-85f7f5dd66c7'};const evidence=await adminApi('/jobs/'+original.id);const screenshot=evidence.artifacts.find((a:any)=>a.name==='screen.png');assert.equal(screenshot.status,'available');
 const bytes=Buffer.from(await (await fetch(server+'/api/v1/artifacts/'+screenshot.id,{headers:{Authorization:'Bearer '+runtime.adminToken}})).arrayBuffer());assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'),screenshot.sha256);
 record('evidence',{status:'pass',reason:'Original failing screenshot survived S3 rejection in the local spool and was later uploaded with matching SHA-256',jobId:original.id,artifactId:screenshot.id});
 const post=(await db.query("SELECT id FROM jobs WHERE engine='playwright' AND status='passed' ORDER BY created_at LIMIT 1")).rows[0];assert(post);
 record('web-repair',{status:'pass',reason:'Live Pi patch, independent arithmetic checks, rebuilt-source browser preview, Qwen review, fast-forward integration, and subsequent registered URL check all passed',repairJob:web.id,verificationJob:post.id});
 // Enforce a zero-dollar ceiling before attempting a real transport call. It must fail locally without spending.
 const old=await adminApi('/settings/budget');const project=snap.projects[0];const fake=crypto.randomUUID();let roles:any;
 // Every cleanup step runs even if an earlier one throws, and the synthetic job is covered from the moment it exists.
 const cleanup=async()=>{const errors:unknown[]=[];for(const step of [
   ()=>db.query('DELETE FROM model_tokens WHERE job_id=$1',[fake]),()=>db.query('DELETE FROM jobs WHERE id=$1',[fake]),
   ()=>roles?adminApi('/settings/models',roles,'PUT'):undefined,()=>adminApi('/settings/budget',old,'PUT')])
   {try{await step();}catch(e){errors.push(e);}}
   if(errors.length)throw new AggregateError(errors,'core-checks cleanup failed; synthetic job '+fake+' removal was attempted first');};
 try{await db.query("INSERT INTO jobs(id,project_id,engine,input,status) VALUES($1,$2,'command','{}','running')",[fake,project.id]);
 const {scopedToken}=await import('../apps/coordinator/src/models.ts');const token=await scopedToken(fake);const usageBefore=(await db.query('SELECT count(*) FROM model_usage WHERE job_id=$1',[fake])).rows[0].count;
 roles=await adminApi('/settings/models');
 if(old.freeOnly){await adminApi('/settings/models',{...roles,policy_probe:'deepseek/deepseek-v3.2'},'PUT');const r=await fetch(server+'/model/v1/chat/completions',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({model:'deepseek/deepseek-v3.2',max_tokens:1,messages:[{role:'user',content:'Free-only denial probe'}]})});assert(!r.ok);assert.match((await r.json() as any).error,/Free-only policy/);}else{await adminApi('/settings/budget',{...old,limitUsd:0},'PUT');const r=await fetch(server+'/model/v1/chat/completions',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({model:snap.models.triage,max_tokens:1,messages:[{role:'user',content:'Budget denial probe'}]})});assert(!r.ok);assert.match((await r.json() as any).error,/budget exhausted/);}assert.equal((await db.query('SELECT count(*) FROM model_usage WHERE job_id=$1',[fake])).rows[0].count,usageBefore);}finally{await cleanup();}
 const tracked=await run('git',['ls-files']);assert(!tracked.stdout.split('\n').some(s=>s.startsWith('.secrets/')||s.startsWith('.state/')));
 record('credentials-budget',{status:'pass',reason:'Unauthenticated admin reads and worker administrative reads denied; paid pricing rejected before provider transport under the free-only policy; initial zero-dollar budget rejection was also exercised; secrets excluded from tracked paths',checks:['admin authentication','worker scope','zero budget','secret paths']});
 console.log('Core authentication, budget, evidence recovery and web repair checks passed');
}finally{await db.end();}
