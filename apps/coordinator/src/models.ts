import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {db,setting} from './db.ts';
import {config,secretDir,digest,redact} from './config.ts';
let catalog:{data:any[]}|undefined;
export async function modelsCatalog(refresh=false){if(!catalog||refresh){const r=await fetch(config.openrouterUrl+'/models',{signal:AbortSignal.timeout(20000)});if(!r.ok)throw Error('Model catalog unavailable: '+r.status);catalog=await r.json() as any;}return catalog!;}
export async function providerKey(){
 const bao=path.join(secretDir,'bao-app-token');
 if(fs.existsSync(bao)){
  const r=await fetch(config.baoUrl+'/v1/secret/data/providers/openrouter',{headers:{'X-Vault-Token':fs.readFileSync(bao,'utf8').trim()},signal:AbortSignal.timeout(5000)});
  if(r.ok){const j:any=await r.json();return j.data.data.apiKey as string;}
 }
 throw Error('OpenRouter key must be imported into OpenBao first');
}
export async function scopedToken(jobId:string,pool:{query:(...a:any[])=>Promise<any>}=db){const token=crypto.randomBytes(32).toString('hex');await pool.query("INSERT INTO model_tokens(token_hash,job_id,expires_at) VALUES($1,$2,now()+interval '1 hour')",[digest(token),jobId]);return token;}
export async function modelRequest(jobId:string,body:any){
 const budget=await setting('budget');const roles=await setting('models');
 if(!Object.values(roles).includes(body.model))throw Error('Model is not in the configured allowlist');
 if(!Array.isArray(body.messages)||!body.messages.length)throw Error('messages required');
 const encoded=JSON.stringify(body);if(encoded.length>2_000_000)throw Error('Model payload too large');
 const model=(await modelsCatalog()).data.find((m:any)=>m.id===body.model);if(!model)throw Error('Configured model unavailable');
 if(budget.freeOnly){if(body.tools?.some((t:any)=>t.type!=='function'))throw Error('Free-only mode permits local function tools only');if(![model.pricing?.prompt,model.pricing?.completion,model.pricing?.request||0,model.pricing?.image||0].every(v=>Number(v)===0))throw Error('Free-only policy rejects nonzero model pricing');body={...body,models:undefined,provider:{...(body.provider||{}),max_price:{prompt:0,completion:0,request:0,image:0}},plugins:[],web_search_options:undefined};}
 if(body.tools?.length&&!model.supported_parameters?.includes('tools'))throw Error('Model lacks tool calling');
 const images=body.messages.flatMap((m:any)=>Array.isArray(m.content)?m.content:[]).filter((p:any)=>p.type==='image_url');
 if(images.length&&!model.architecture?.input_modalities?.includes('image'))throw Error('Model lacks image input');
 const maxTokens=Math.min(Number(body.max_tokens||body.max_completion_tokens||budget.maxOutputTokens),budget.maxOutputTokens);if(!Number.isFinite(maxTokens)||maxTokens<1)throw Error('Invalid token limit');
 // Deliberately conservative: count text bytes as tokens and reserve image allowance.
 const promptRate=Number(model.pricing?.prompt),completionRate=Number(model.pricing?.completion);
 if(!Number.isFinite(promptRate)||!Number.isFinite(completionRate))throw Error('Unknown model pricing');
 const reservation=(encoded.length+images.length*20000)*promptRate+maxTokens*completionRate+Number(model.pricing?.request||0);
 const id=crypto.randomUUID();const client=await db.connect();
 try{await client.query('BEGIN');await client.query("SELECT pg_advisory_xact_lock(79183642)");
 const total=Number((await client.query("SELECT COALESCE(SUM(COALESCE(actual_usd,reserved_usd)),0) AS total FROM model_usage")).rows[0].total);
 const active=Number((await client.query("SELECT COUNT(*) AS n FROM model_usage WHERE status='reserved'")).rows[0].n);
 if(active>=budget.maxParallel)throw Error('Model concurrency limit reached');
 if(reservation>0&&total+reservation>budget.limitUsd)throw Error('Application model budget exhausted');
 await client.query("INSERT INTO model_usage(id,job_id,model,status,reserved_usd) VALUES($1,$2,$3,'reserved',$4)",[id,jobId,body.model,reservation]);await client.query('COMMIT');
 }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
 try{
  const key=await providerKey();
  let r:Response;for(let attempt=0;;attempt++){r=await fetch(config.openrouterUrl+'/chat/completions',{method:'POST',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json','X-Title':'TestingAgent internal pilot'},body:JSON.stringify({...body,stream:false,max_tokens:maxTokens,usage:{include:true}}),signal:AbortSignal.timeout(budget.requestTimeoutSeconds*1000)});if(r.status!==429||attempt>=2)break;await r.arrayBuffer();await new Promise(resolve=>setTimeout(resolve,3000*(attempt+1)));}
  const response:any=await r.json();if(!r.ok)throw Object.assign(Error('Provider request failed ('+r.status+'): '+redact(JSON.stringify(response.error||{})).slice(0,300)),{statusCode:r.status});
  const usage=response.usage||{};let actual=Number(usage.cost);
  if(!Number.isFinite(actual))actual=Number(usage.prompt_tokens||0)*promptRate+Number(usage.completion_tokens||0)*completionRate;
  // Missing usage remains conservatively reserved rather than silently billed as zero.
  if(!usage.prompt_tokens&&!usage.completion_tokens&&!Number.isFinite(Number(usage.cost)))actual=reservation;
  await db.query("UPDATE model_usage SET status='settled',actual_usd=$2,input_tokens=$3,output_tokens=$4,generation_id=$5 WHERE id=$1",[id,actual,usage.prompt_tokens||0,usage.completion_tokens||0,response.id]);return response;
 }catch(e){await db.query("UPDATE model_usage SET status='uncertain',error=$2 WHERE id=$1",[id,redact(String(e)).slice(0,400)]);throw e;}
}
