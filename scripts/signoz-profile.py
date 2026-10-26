#!/usr/bin/env python3
"""Adapt the pinned upstream Foundry compose output into the shared profile."""
import pathlib,shutil,json,sys
import yaml
R=pathlib.Path(__file__).resolve().parents[1];source=R/'upstreams/signoz-foundry/docs/examples/docker/compose/pours/deployment';dest=R/'infra/signoz';dest.mkdir(exist_ok=True)
for folder in ['ingester','telemetrykeeper','telemetrystore']:shutil.copytree(source/folder,dest/folder,dirs_exist_ok=True)
shutil.copyfile(R/'upstreams/signoz-foundry/LICENSE',dest/'UPSTREAM-LICENSE')
v=yaml.safe_load((source/'compose.yaml').read_text());mapping={};services={}
for name,s in v['services'].items():
 key='signoz_'+name.replace('-','_');image=s['image'];image='docker.io/'+image if not image.startswith(('docker.io/','ghcr.io/','quay.io/')) else image;mapping[key]=image
 s['imageKey']=key;s['profiles']=['signoz'];s.pop('container_name',None);s.pop('deploy',None);s['labels']={'testingagent.managed':'true'}
 if name=='signoz-telemetrystore-clickhouse-0-0':s['mem_limit']='2048m'
 elif name=='signoz-signoz-0':s['mem_limit']='512m'
 elif name=='ingester':s['mem_limit']='512m'
 else:s['mem_limit']='256m'
 if 'ports' in s:s['ports']=['127.0.0.1:'+{'8080':'19400','4317':'19417','4318':'19418'}[p.split(':')[0]]+':'+p.split(':')[-1] for p in s['ports']]
 s['volumes']=[('./infra/signoz/'+p[2:]+',z' if p.startswith('./') else p) for p in s.get('volumes',[])]
 services[name]=s
volumes={name:{} for name in v['volumes']}
(R/'infra/signoz-profile.json').write_text(json.dumps({'services':services,'volumes':volumes,'networks':{'signoz-network':{'name':'testingagent-signoz-network'}},'images':mapping},indent=2)+'\n')
print('Foundry source adapted; revisions recorded in tools.lock.json')
