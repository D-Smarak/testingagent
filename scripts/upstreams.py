#!/usr/bin/env python3
"""Fetch isolated, pinned upstream snapshots. Never modify unrelated checkouts."""
import concurrent.futures, json, pathlib, subprocess, time
ROOT=pathlib.Path(__file__).resolve().parents[1]
REPOS={
'pi':'earendil-works/pi','artemis':'google/artemis','maestro':'mobile-dev-inc/Maestro','playwright':'microsoft/playwright',
'postgres':'postgres/postgres','seaweedfs':'seaweedfs/seaweedfs','rclone':'rclone/rclone','openbao':'openbao/openbao',
'sops':'getsops/sops','age':'FiloSottile/age','passbolt':'passbolt/passbolt_api','passbolt-cli':'passbolt/go-passbolt-cli',
'restic':'restic/restic','prometheus':'prometheus/prometheus','grafana':'grafana/grafana','node_exporter':'prometheus/node_exporter',
'alertmanager':'prometheus/alertmanager','otel-collector':'open-telemetry/opentelemetry-collector-contrib',
'signoz':'SigNoz/signoz','signoz-foundry':'SigNoz/foundry','gatus':'TwiN/gatus','schemathesis':'schemathesis/schemathesis',
'k6':'grafana/k6','toxiproxy':'Shopify/toxiproxy','gitleaks':'gitleaks/gitleaks','trivy':'aquasecurity/trivy',
'ansible':'ansible/ansible','caddy':'caddyserver/caddy','scrcpy':'Genymobile/scrcpy','mailpit':'axllent/mailpit'}
lock=ROOT/'tools.lock.json'
existing=json.loads(lock.read_text()) if lock.exists() else {'schemaVersion':1,'tools':{}}
def run(args,cwd=None):
 return subprocess.run(args,cwd=cwd,text=True,capture_output=True,check=True,timeout=180).stdout.strip()
def fetch(item):
 name,repo=item;dest=ROOT/'upstreams'/name;url=f'https://github.com/{repo}.git'
 try:
  prior=existing['tools'].get(name,{})
  if not (dest/'.git').exists():run(['git','clone','--depth','1','--filter=blob:none',url,str(dest)])
  if prior.get('revision'):
   if run(['git','rev-parse','HEAD'],dest)!=prior['revision']:
    run(['git','fetch','--depth','1','origin',prior['revision']],dest);run(['git','checkout','--detach',prior['revision']],dest)
  revision=run(['git','rev-parse','HEAD'],dest)
  licenses=[str(p.relative_to(dest)) for p in dest.iterdir() if p.name.upper().startswith(('LICENSE','COPYING'))]
  result={**prior,'repository':url,'revision':revision,'sourcePath':str(dest.relative_to(ROOT)),'licenseFiles':licenses,'sourceStatus':'cloned','updatedAt':time.strftime('%Y-%m-%dT%H:%M:%SZ',time.gmtime())}
  print(json.dumps({'tool':name,'source':'cloned','revision':revision[:12]}),flush=True)
  return name,result
 except Exception as e:
  print(json.dumps({'tool':name,'source':'failed','reason':str(e)}),flush=True)
  return name,{**existing['tools'].get(name,{}),'repository':url,'sourceStatus':'failed','sourceError':str(e)}
(ROOT/'upstreams').mkdir(exist_ok=True)
with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
 for name,result in pool.map(fetch,REPOS.items()):
  existing['tools'][name]=result
  lock.write_text(json.dumps(existing,indent=2)+'\n')
