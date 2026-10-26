import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {chromium} from 'playwright';
import {devicePackage,type EngineResult} from '../../contracts/src/index.ts';
import {root,state,adb,sdk,run,env,evidenceDir,evidence,logEvidence,under} from './runtime.ts';
export async function androidDevices(){const r=await run(adb,['devices','-l'],{timeout:5000});return r.stdout.split('\n').slice(1).filter(l=>/\sdevice\s/.test(l)).map(l=>({id:l.split(/\s/)[0],info:{status:'connected',description:l.split(/\s/).slice(2).join(' '),authorizedPackages:[devicePackage]}}));}
export function assertPackage(pkg:string){if(pkg!==devicePackage)throw Error('Android package is not authorized: '+pkg);}
export async function deviceReady(serial:string){const r=await run(adb,['-s',serial,'get-state'],{timeout:5000});if(r.stdout.trim()!=='device')throw Error('Authorized Android device is disconnected');const battery=await run(adb,['-s',serial,'shell','dumpsys','battery'],{timeout:5000});const level=Number(battery.stdout.match(/level:\s*(\d+)/)?.[1]||0);if(level<5)throw Error('Android battery below 5%; device testing postponed');return {level,charging:/powered: true/.test(battery.stdout)};}
export async function androidCapture(serial:string,dir:string,name='screen.png'){
 // exec-out preserves PNG bytes; run() intentionally decodes text so use a direct subprocess here.
 const {spawn}=await import('node:child_process');const file=path.join(dir,name);
 await new Promise<void>((resolve,reject)=>{const child=spawn(adb,['-s',serial,'exec-out','screencap','-p'],{env:env()});const output=fs.createWriteStream(file);let error='',exited=false,finished=false,done=false;const timer=setTimeout(()=>{child.kill();finish(Error('Screenshot timed out'));},10000);const finish=(e?:Error)=>{if(done)return;if(e||exited&&finished){done=true;clearTimeout(timer);e?reject(e):resolve();}};child.stdout.pipe(output);child.stderr.on('data',b=>error+=b.toString());output.on('error',finish);output.on('finish',()=>{finished=true;finish();});child.on('error',finish);child.on('close',code=>{exited=true;finish(code!==0?Error('Screenshot unavailable: '+error):undefined);});});
 return evidence(file,'image/png');
}
export async function browser(job:any,signal?:AbortSignal):Promise<EngineResult>{
 const base=evidenceDir(job.id);const dir=job.captureTag?path.join(base,job.captureTag):base;fs.mkdirSync(dir,{recursive:true});const items:any[]=[];const project=job.project;
 const baseUrl=job.input?.baseUrl||project.baseUrl;if(!baseUrl)throw Error('Project baseUrl required');
 const browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH});const context=await browser.newContext({recordVideo:{dir:path.join(dir,'video'),size:{width:960,height:720}}});
 const page=await context.newPage();await context.tracing.start({screenshots:true,snapshots:true,sources:true});const consoleLog:string[]=[];
 page.on('console',m=>consoleLog.push(`${m.type()}: ${m.text()}`));page.on('pageerror',e=>consoleLog.push('pageerror: '+e.message));page.on('requestfailed',r=>consoleLog.push('requestfailed: '+r.url()+' '+r.failure()?.errorText));
 const abort=()=>browser.close().catch(()=>{});signal?.addEventListener('abort',abort,{once:true});let failure:unknown;
 try{
  const response=await page.goto(baseUrl,{waitUntil:'domcontentloaded',timeout:20000});if(response&&response.status()>=400)throw Error('Navigation returned HTTP '+response.status());
  if(project.browserTest){const test=await import(pathToFileURL(project.browserTest).href+'?t='+Date.now());await test.check(page,baseUrl);}else{await page.locator('body').waitFor({state:'visible',timeout:10000});if(consoleLog.some(line=>line.startsWith('pageerror:')))throw Error('Page raised an unhandled JavaScript error');}
 }catch(e){failure=e;}
 try{await page.screenshot({path:path.join(dir,'screen.png'),fullPage:true});items.push(evidence(path.join(dir,'screen.png')));}catch(e){items.push(logEvidence(dir,'missing-screenshot.txt',String(e)));}
 await context.tracing.stop({path:path.join(dir,'trace.zip')}).catch(()=>{});if(fs.existsSync(path.join(dir,'trace.zip')))items.push(evidence(path.join(dir,'trace.zip')));
 await context.close();await browser.close();signal?.removeEventListener('abort',abort);
 for(const f of fs.existsSync(path.join(dir,'video'))?fs.readdirSync(path.join(dir,'video')):[])items.push(evidence(path.join(dir,'video',f),'video/webm'));
 items.push(logEvidence(dir,'browser.log',consoleLog.join('\n')));
 if(failure)items.push(logEvidence(dir,'failure.txt',String(failure)));
 for(const item of items)item.name=item.name.replace(/[^a-zA-Z0-9._-]/g,'_');
 return {status:failure?'failed':'passed',summary:failure?'Browser acceptance failed: '+String(failure).slice(0,250):project.browserTest?'Browser acceptance passed':'Browser navigation smoke passed; no custom assertions configured',evidence:items.map(i=>({...i,name:job.captureTag?job.captureTag+'-'+i.name:i.name})),details:{baseUrl,engine:'playwright',coverage:project.browserTest?'registered-assertions':'navigation-smoke',checkedAt:new Date().toISOString()}};
}
export async function maestro(job:any,signal?:AbortSignal):Promise<EngineResult>{
 const base=evidenceDir(job.id);const dir=job.captureTag?path.join(base,job.captureTag):base;fs.mkdirSync(dir,{recursive:true});assertPackage(job.project.packageName);const serial=job.device_id;if(!serial)throw Error('Device id required');await deviceReady(serial);
 const flow=job.project.maestroFlow||path.join(root,'fixtures/android/check.yaml');
 const {parse}=await import('yaml');const docs=(await import('yaml')).parseAllDocuments(fs.readFileSync(flow,'utf8'));if(docs[0]?.toJSON()?.appId!==devicePackage)throw Error('Maestro flow package mismatch');
 function validateScope(value:any){if(Array.isArray(value)){for(const item of value)validateScope(item);}else if(value&&typeof value==='object'){for(const [key,child] of Object.entries(value)){if(key==='appId'&&child!==devicePackage)throw Error('Nested Maestro package is not authorized');if(['launchApp','clearState','stopApp'].includes(key)&&typeof child==='string'&&child!==devicePackage)throw Error('Maestro package operation is not authorized');if(key==='pressKey'&&typeof child==='string'&&!['ENTER','TAB'].includes(child))throw Error('Global device key is not authorized');validateScope(child);}}}for(const doc of docs)validateScope(doc.toJSON());
 const raw=fs.readFileSync(flow,'utf8');if(/\b(runScript|evalScript|openLink|runFlow|clearKeychain|setLocation)\s*:/.test(raw))throw Error('Flow contains an unapproved device operation');
 const out=path.join(dir,'maestro');fs.mkdirSync(out,{recursive:true});
 const result=await run(path.join(root,'.tools/bin/maestro'),['--device',serial,'test','--test-output-dir',out,'--debug-output',out,'--format','junit','--output',path.join(dir,'junit.xml'),flow],{timeout:180000,signal});
 const items:any[]=[logEvidence(dir,'maestro.log',result.stdout+'\n'+result.stderr)];
 try{items.push(await androidCapture(serial,dir));}catch(e){items.push(logEvidence(dir,'missing-screenshot.txt',String(e)));}
 function collect(p:string){for(const f of fs.readdirSync(p,{withFileTypes:true})){const full=path.join(p,f.name);if(f.isDirectory())collect(full);else if(f.name.endsWith('.png')||f.name.endsWith('.mp4')||f.name.endsWith('.json')||f.name.endsWith('.xml')){const flat=path.join(dir,'maestro-'+items.length+'-'+f.name.replace(/[^a-zA-Z0-9._-]/g,'_'));fs.copyFileSync(full,flat);items.push(evidence(flat));}}}collect(out);
 if(fs.existsSync(path.join(dir,'junit.xml')))items.push(evidence(path.join(dir,'junit.xml'),'application/xml'));
 const pid=await run(adb,['-s',serial,'shell','pidof',devicePackage],{timeout:5000});if(pid.stdout.trim()){
 const logcat=await run(adb,['-s',serial,'logcat','--pid='+pid.stdout.trim().split(' ')[0],'-d','-t','200'],{timeout:10000});items.push(logEvidence(dir,'logcat.txt',logcat.stdout+logcat.stderr));}
 const disconnected=result.code!==0&&/device.*(?:offline|not found|not connected|disconnected)|connection.*(?:closed|reset)|device_disconnected/i.test(result.stdout+result.stderr);
 return {status:disconnected?'blocked':result.code===0?'passed':'failed',summary:disconnected?'Android transport interrupted':result.code===0?'Android Maestro acceptance passed':'Android Maestro acceptance failed',evidence:items.map(i=>({...i,name:job.captureTag?job.captureTag+'-'+i.name:i.name})),exitCode:result.code,details:{deviceId:serial,packageName:devicePackage,interrupted:disconnected,recoverableDevice:disconnected}};
}
export async function command(job:any,signal?:AbortSignal):Promise<EngineResult>{
 const dir=evidenceDir(job.id);if(!job.project.sourcePath||!job.project.testCommand?.length)throw Error('Registered source path and test command required');const cwd=under('/home/dabs/coding',job.project.sourcePath);
 const {independentChecks}=await import('./repair.ts');const result=await independentChecks(job.project,cwd,signal);return {status:result.code===0?'passed':'failed',summary:'Registered project checks '+(result.code===0?'passed':'failed'),evidence:[logEvidence(dir,'checks.log',result.stdout+'\n'+result.stderr)],exitCode:result.code};
}

export async function install(job:any,signal?:AbortSignal):Promise<EngineResult>{
 assertPackage(job.project.packageName);await deviceReady(job.device_id);const file=under(job.project.sourcePath,job.project.apkPath);const dir=evidenceDir(job.id);const buildTools=fs.readdirSync(path.join(sdk,'build-tools')).filter(v=>/^\d/.test(v)).sort().reverse()[0];const info=await run(path.join(sdk,'build-tools',buildTools,'aapt'),['dump','badging',file],{timeout:15000,signal});const actual=info.stdout.match(/package: name='([^']+)'/)?.[1];if(info.code!==0||actual!==devicePackage)throw Error('APK manifest package is not authorized');
 const reverse=await run(adb,['-s',job.device_id,'reverse','tcp:18500','tcp:18500'],{timeout:10000,signal});if(reverse.code)throw Error('Pilot API forwarding failed');const result=await run(adb,['-s',job.device_id,'install','-r',file],{timeout:60000,signal});return {status:result.code===0?'passed':'failed',summary:result.code===0?'Authorized pilot APK installed with an exclusive device lease':'Pilot installation failed',evidence:[logEvidence(dir,'install.log',result.stdout+'\n'+result.stderr)],exitCode:result.code,details:{packageName:actual,deviceId:job.device_id,apkSha256:evidence(file).sha256}};
}
