// Project-owned, job-scoped MCP surface. No credentials or arbitrary filesystem access.
import readline from 'node:readline';import fs from 'node:fs';
const context=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
const owner=process.ppid;setInterval(()=>{if(process.ppid!==owner)process.exit(0);},1000).unref();
const lines=readline.createInterface({input:process.stdin});
for await(const line of lines){let req;try{req=JSON.parse(line);if(req.id===undefined)continue;let result;
if(req.method==='initialize')result={protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'testingagent-job',version:'0.1.0'}};
else if(req.method==='ping')result={};
else if(req.method==='tools/list')result={tools:[{name:'context',description:'Read verified job history and acceptance requirements for this repair.',inputSchema:{type:'object',properties:{},additionalProperties:false}}]};
else if(req.method==='tools/call'&&req.params?.name==='context')result={content:[{type:'text',text:JSON.stringify(context)}]};
else {process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,error:{code:-32601,message:'Unsupported method'}})+'\n');continue;}
process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,result})+'\n');}catch{if(req?.id!==undefined)process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,error:{code:-32602,message:'Invalid request'}})+'\n');}}
