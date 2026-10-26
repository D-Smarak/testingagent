import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
export const root=path.resolve(process.env.TESTINGAGENT_ROOT||process.cwd());
export const state=path.join(root,'.state');
export const secretDir=path.join(root,'.secrets');
fs.mkdirSync(state,{recursive:true,mode:0o700});
fs.mkdirSync(secretDir,{recursive:true,mode:0o700});
export function privateJson(name:string,value:unknown){const p=path.join(secretDir,name);fs.writeFileSync(p,JSON.stringify(value,null,2)+'\n',{mode:0o600});fs.chmodSync(p,0o600);return p;}
const runtimeFile=path.join(secretDir,'runtime.json');
if(!fs.existsSync(runtimeFile))privateJson('runtime.json',{adminToken:crypto.randomBytes(32).toString('hex'),databasePassword:crypto.randomBytes(24).toString('hex'),s3AccessKey:'testingagent',s3SecretKey:crypto.randomBytes(24).toString('hex'),grafanaPassword:crypto.randomBytes(24).toString('hex'),resticPassword:crypto.randomBytes(32).toString('hex')});
export const runtime=JSON.parse(fs.readFileSync(runtimeFile,'utf8'));
export const config={port:Number(process.env.PORT||18401),host:process.env.HOST||'127.0.0.1',databaseUrl:process.env.DATABASE_URL||`postgresql://testingagent:${runtime.databasePassword}@127.0.0.1:15432/testingagent`,s3Endpoint:process.env.S3_ENDPOINT||'http://127.0.0.1:18333',bucket:'testingagent-evidence',baoUrl:process.env.BAO_ADDR||'http://127.0.0.1:18200',openrouterUrl:process.env.OPENROUTER_BASE_URL||'https://openrouter.ai/api/v1',publicUrl:process.env.PUBLIC_URL||'http://127.0.0.1:18401'};
export const digest=(v:string|Buffer)=>crypto.createHash('sha256').update(v).digest('hex');
export function equal(a:string,b:string){const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&crypto.timingSafeEqual(x,y);}
export function redact(v:string){return v.replace(/\bsk-(?:or-v1-)?[a-zA-Z0-9_-]{12,}\b/g,'[REDACTED]').replace(/(Bearer\s+)[a-zA-Z0-9._-]+/gi,'$1[REDACTED]');}

fs.chmodSync(state,0o700);
