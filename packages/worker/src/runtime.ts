import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
export const root=path.resolve(process.env.TESTINGAGENT_ROOT||process.cwd());
export const state=path.join(root,'.state');
export const toolBin=path.join(root,'.tools/bin');
export const adb=process.env.ADB_PATH||'/home/dabs/.cache/android-sdk/platform-tools/adb';
export const sdk=process.env.ANDROID_HOME||'/home/dabs/.cache/android-sdk';
export const javaHome=path.join(root,'.tools/jdk17');
export const safeText=(s:string)=>s.replace(/\bsk-(?:or-v1-)?[a-zA-Z0-9_-]{12,}\b/g,'[REDACTED]').replace(/(Bearer\s+)[a-zA-Z0-9._-]+/gi,'$1[REDACTED]');
export function env(extra:NodeJS.ProcessEnv={}){return {...process.env,PATH:[toolBin,path.join(javaHome,'bin'),path.dirname(adb),process.env.PATH].join(':'),JAVA_HOME:javaHome,MAESTRO_CLI_NO_ANALYTICS:'1',ANDROID_HOME:sdk,ANDROID_SDK_ROOT:sdk,PLAYWRIGHT_BROWSERS_PATH:path.join(root,'.tools/playwright'),UV_CACHE_DIR:path.join(state,'uv-cache'),...extra};}
export async function run(command:string,args:string[],opts:{cwd?:string;timeout?:number;env?:NodeJS.ProcessEnv;signal?:AbortSignal}={}){
 return new Promise<{code:number;stdout:string;stderr:string}>((resolve,reject)=>{
  const child=spawn('python3',[path.join(root,'scripts/process-supervisor.py'),command,...args],{cwd:opts.cwd||root,env:env(opts.env),detached:true,stdio:['ignore','pipe','pipe']});let stdout='',stderr='',done=false;
  const kill=()=>{try{process.kill(-child.pid!,'SIGTERM');}catch{}setTimeout(()=>{try{process.kill(-child.pid!,'SIGKILL');}catch{}},1500).unref();};
  const timeout=setTimeout(kill,opts.timeout||120000);opts.signal?.addEventListener('abort',kill,{once:true});
  child.stdout.on('data',b=>{if(stdout.length<4_000_000)stdout+=b.toString();});child.stderr.on('data',b=>{if(stderr.length<4_000_000)stderr+=b.toString();});
  child.on('error',e=>{if(!done){done=true;clearTimeout(timeout);opts.signal?.removeEventListener('abort',kill);reject(e);}});
  child.on('close',code=>{if(!done){done=true;clearTimeout(timeout);opts.signal?.removeEventListener('abort',kill);resolve({code:code??-1,stdout:safeText(stdout),stderr:safeText(stderr)});}});
 });
}
export function under(base:string,candidate:string){const b=fs.realpathSync(base);const c=fs.realpathSync(candidate);if(c!==b&&!c.startsWith(b+path.sep))throw Error('Path escapes registered root');return c;}
const attempts=new Map<string,string>();
export function clearAttempt(id:string){attempts.delete(id);}
export function setAttempt(id:string,fence:string){attempts.set(id,fence);}
export function evidenceDir(jobId:string){if(!/^[a-f0-9-]{36}$/.test(jobId))throw Error('Invalid job id');const p=path.join(state,'spool',jobId,...(attempts.has(jobId)?[attempts.get(jobId)!]:[]));fs.mkdirSync(p,{recursive:true,mode:0o700});return p;}
export function evidence(file:string,mime?:string){const b=fs.readFileSync(file);return {name:path.basename(file),path:file,mime:mime||({'png':'image/png','zip':'application/zip','mp4':'video/mp4','json':'application/json','html':'text/html'}[path.extname(file).slice(1)]||'text/plain'),sha256:crypto.createHash('sha256').update(b).digest('hex'),size:b.length};}
export function logEvidence(dir:string,name:string,text:string){const p=path.join(dir,name);fs.writeFileSync(p,safeText(text));return evidence(p);}
export type WorkerCredentials={id:string;token:string;server:string};
export function credentials():WorkerCredentials{return JSON.parse(fs.readFileSync(path.join(root,'.secrets/worker.json'),'utf8'));}
export async function api(url:string,body?:unknown,job?:any,method?:string){const c=credentials();const headers:Record<string,string>={'Authorization':'Bearer '+c.token};if(body!==undefined)headers['Content-Type']='application/json';if(job)headers['x-job-fence']=job.fence;const r=await fetch(c.server+url,{method:method||(body===undefined?'GET':'POST'),headers,body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(20000)});const result:any=await r.json();if(!r.ok)throw Error(result.error||'Worker API '+r.status);return result;}
export async function upload(job:any,item:any){const c=credentials();const data=fs.readFileSync(item.path);const response=await fetch(`${c.server}/api/v1/jobs/${job.id}/artifacts`,{method:'POST',headers:{Authorization:'Bearer '+c.token,'x-job-fence':job.fence,'Content-Type':'application/octet-stream','x-artifact-name':item.name.replace(/[^a-zA-Z0-9._-]/g,'_'),'x-artifact-mime':item.mime,'x-artifact-sha256':item.sha256},body:data,signal:AbortSignal.timeout(30000)});const value:any=await response.json();if(!response.ok)throw Error(value.error||'Artifact upload failed');return value;}
