import fs from 'node:fs';
import path from 'node:path';
import {type EngineResult,devicePackage} from '../../contracts/src/index.ts';
import {root,state,adb,run,api,evidenceDir,evidence,logEvidence,credentials} from './runtime.ts';
import {assertPackage,deviceReady,androidCapture} from './engines.ts';
export async function artemis(job:any,signal?:AbortSignal):Promise<EngineResult>{
 assertPackage(job.project.packageName);if(!job.device_id)throw Error('Device id required');await deviceReady(job.device_id);const dir=evidenceDir(job.id);
 const token=await api(`/api/v1/jobs/${job.id}/model-token`,{},job);const roles=job.modelRoles||JSON.parse(fs.readFileSync(path.join(state,'model-roles.json'),'utf8'));
 const base={provider:'openai',model:roles.vision,temperature:0,enable_grounding:false,fallback:{provider:'openai',model:roles.vision}};
 const nodes=['planner','operator','operator_summarizer','summarizer','log_reader_sub_agent','log_analyzer','diagnoser','checker','planner_avatar','history_analyzer_expert','diagnoser_expert','explorer','history_analyzer','validator_pixel_safety_net','planner_validation','output_analyzer','outputter','hopper','video_analyzer','object_detector','step_summarizer'];
 const config={default:base,nodes:Object.fromEntries(nodes.map(n=>[n,{...base}])),agent:{flash:{max_turns:15,explorer_mode:'pro',step_summarizer:{enabled:false}},pro:{explorer:{mode:'pro'},planner_validation:{enabled:false},committee:{enabled:false},checker:{enabled:true,final_check:true,final_check_max_attempts:1,checkpoint_max_repairs:1,assert_failure_policy:'halt'},video_analyzer:{enabled:false}},memory:{transcript:{enabled:false},runtime:{max_concurrency:1,retry_limit:1},chunking:{model:roles.vision}}}};
 const configPath=path.join(dir,'artemis.jsonc');fs.writeFileSync(configPath,JSON.stringify(config,null,2));
 const started=await run(adb,['-s',job.device_id,'shell','am','start','-n',devicePackage+'/.MainActivity'],{timeout:10000});if(started.code!==0)throw Error('Could not launch authorized pilot');
 const goal=job.input.goal||'In the locked TestingAgent pilot app, tap Calculate total once, read the exact displayed total, and save it in a note. This exploration is complete when the displayed value is recorded, regardless of whether it equals $15.00. Record a mismatch if any; do not try to make the displayed value change. Do not open other apps, change settings, purchase anything, or clear data.';
 const result=await run(path.join(root,'.tools/artemis-venv/bin/artemis'),['run',goal,'--standalone','--profile','pro','--locked-app',devicePackage,'--device-serial',job.device_id,'--explorer-pro-mode','pro','--disable-committee','--disable-planner-validation','--verification-level','final','--traces-path',path.join(dir,'compiled-traces')],{timeout:240000,signal,env:{OPENAI_API_KEY:token.token,OPENAI_BASE_URL:credentials().server+'/model/v1',ARTEMIS_ARTEMIS_JSONC:configPath,ARTEMIS_APP_DIR:path.join(dir,'artemis-state'),ARTEMIS_TRACES_DIR:path.join(dir,'artemis-traces'),ARTEMIS_STANDALONE:'1',ARTEMIS_USE_USER_DIR:'true',POSTHOG_DISABLED:'true',ANONYMIZED_TELEMETRY:'false'}});
 const items:any[]=[logEvidence(dir,'artemis.log',result.stdout+'\n'+result.stderr),evidence(configPath)];
 try{items.push(await androidCapture(job.device_id,dir));}catch(e){items.push(logEvidence(dir,'missing-screenshot.txt',String(e)));}
 const traceRoot=path.join(dir,'artemis-traces');let index=0;
 function collect(p:string){for(const f of fs.readdirSync(p,{withFileTypes:true})){const full=path.join(p,f.name);if(f.isDirectory())collect(full);else if(/\.(png|mp4|json|html)$/.test(f.name)&&fs.statSync(full).size<30*1024*1024){const dest=path.join(dir,`artemis-${++index}-`+f.name.replace(/[^a-zA-Z0-9._-]/g,'_'));fs.copyFileSync(full,dest);items.push(evidence(dest));}}}if(fs.existsSync(traceRoot))collect(traceRoot);const compiled=path.join(dir,'compiled-traces');if(fs.existsSync(compiled))collect(compiled);
 // Artemis task completion and product correctness are deliberately separate.
 return {status:result.code===0?'passed':'failed',summary:result.code===0?'Artemis completed the locked-package exploration; acceptance is verified separately':'Artemis exploration failed or was bounded by timeout',evidence:items,exitCode:result.code,details:{deviceId:job.device_id,packageName:devicePackage,profile:'pro',productAcceptance:'requires independent Maestro check'}};
}
