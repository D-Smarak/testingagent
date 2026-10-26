import fs from 'node:fs';
import path from 'node:path';
import {root,state,api,upload,credentials,evidenceDir,safeText,logEvidence,evidence,setAttempt,clearAttempt,run,adb} from './runtime.ts';
import {browser,maestro,command,install,androidDevices} from './engines.ts';
import {repair} from './repair.ts';
import {artemis} from './artemis.ts';
import type {EngineResult} from '../../contracts/src/index.ts';
let stopping=false;let active:any=null;let abort:AbortController|undefined;
const capabilities={engines:['playwright','maestro','artemis','repair','command','install'],platform:process.platform,architecture:process.arch,version:'0.1.0'};
async function heartbeat(){const devices=await androidDevices().catch(()=>[]);const r=await api('/api/v1/worker/heartbeat',{capabilities,devices,jobId:active?.id,fence:active?.fence});if(active&&r.jobActive===false)abort?.abort();}
async function flushSpool(){const spool=path.join(state,'spool');if(!fs.existsSync(spool))return;const manifests:string[]=[];function find(p:string){for(const e of fs.readdirSync(p,{withFileTypes:true})){const f=path.join(p,e.name);if(e.isDirectory())find(f);else if(e.name==='pending.json')manifests.push(f);}}find(spool);for(const manifest of manifests){try{const data=JSON.parse(fs.readFileSync(manifest,'utf8'));const remaining=[];for(const item of data.evidence){try{await upload(data.job,item);}catch{remaining.push(item);}}if(remaining.length)fs.writeFileSync(manifest,JSON.stringify({...data,evidence:remaining},null,2));else{if(data.finalize)await api('/api/v1/worker/finalize-evidence',{jobId:data.job.id,fence:data.job.fence});fs.unlinkSync(manifest);}}catch{}}}
async function execute(job:any){active=job;setAttempt(job.id,job.fence);abort=new AbortController();const dir=evidenceDir(job.id);let result:EngineResult;
 try{await api(`/api/v1/jobs/${job.id}/events`,{kind:'started',data:{engine:job.engine}},job);const fn=({playwright:browser,maestro,artemis,repair,command,install} as any)[job.engine];if(!fn)throw Error('Unsupported engine');result=await fn(job,abort.signal);}catch(e){let disconnected=false;if(job.device_id){try{const r=await run(adb,['-s',job.device_id,'get-state'],{timeout:5000});disconnected=r.code!==0||r.stdout.trim()!=='device';}catch{disconnected=true;}}result={status:abort.signal.aborted||disconnected?'blocked':'failed',summary:safeText(String(e)).slice(0,500),evidence:[logEvidence(dir,'exception.txt',String(e)),...fs.readdirSync(dir).filter(n=>/\.(log|patch|png|zip)$/.test(n)).map(n=>evidence(path.join(dir,n)))],details:{exception:true,cancelled:abort.signal.aborted,interrupted:disconnected,recoverableDevice:disconnected}};}
 const pending:any[]=[];for(const item of result.evidence){if(!item.path)continue;try{const record=await upload(job,item);item.id=record.id;item.status='available';}catch(e){item.status='pending';pending.push(item);}}
 const finalize=pending.length>0&&result.status==='passed';const candidate=finalize?JSON.parse(JSON.stringify(result)):undefined;
 if(pending.length)fs.writeFileSync(path.join(dir,'pending.json'),JSON.stringify({job:{id:job.id,fence:job.fence},evidence:pending,finalize},null,2),{mode:0o600});
 if(pending.length&&result.status==='passed'){result.status='blocked';result.summary='Verification finished but evidence uploads are pending; retry after storage recovery';result.details={...result.details,verified:false,evidencePending:true,verificationCandidate:candidate};}
 fs.writeFileSync(path.join(dir,'result.json'),JSON.stringify(result,null,2));
 try{await api('/api/v1/worker/result',{jobId:job.id,fence:job.fence,result});}catch(e){console.error('Result acknowledgement failed; lease reconciliation will preserve job state:',safeText(String(e)));}
 console.log(new Date().toISOString(),job.engine,job.id,result.status,result.summary);clearAttempt(job.id);active=null;abort=undefined;
}
process.on('SIGTERM',()=>{stopping=true;abort?.abort();});process.on('SIGINT',()=>{stopping=true;abort?.abort();});
fs.mkdirSync(state,{recursive:true});credentials();fs.writeFileSync(path.join(state,'worker.pid'),String(process.pid));
console.log('TestingAgent worker started; outbound polling only');
const timer=setInterval(()=>heartbeat().catch(e=>console.error('Heartbeat:',safeText(String(e)))),15000);timer.unref();
while(!stopping){try{await heartbeat();await flushSpool();const {job}=await api('/api/v1/worker/lease',{});if(job)await execute(job);else await new Promise(r=>setTimeout(r,2000));}catch(e){console.error('Worker reconnect:',safeText(String(e)));await new Promise(r=>setTimeout(r,5000));}}
clearInterval(timer);
