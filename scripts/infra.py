#!/usr/bin/env python3
"""Project-scoped rootless infrastructure with digest-pinned images."""
import concurrent.futures,hashlib,json,os,pathlib,secrets,subprocess,sys
from platform_utils import available_memory_bytes, bind_mount_user, build_network, compose_command, compose_env, container_engine, selinux_enforcing, volume as mnt

ROOT=pathlib.Path(__file__).resolve().parents[1];SECRETS=ROOT/'.secrets';STATE=ROOT/'.state'

def private(name,data):
 p=SECRETS/name
 fd=os.open(p,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600)
 with os.fdopen(fd,'w') as f:f.write(data)
 p.chmod(0o600)

def runtime_config():
 for p in [SECRETS,STATE,ROOT/'infra/config']:
  p.mkdir(parents=True,exist_ok=True)
 SECRETS.chmod(0o700)
 runtime=SECRETS/'runtime.json'
 if not runtime.exists():private('runtime.json',json.dumps({'adminToken':secrets.token_hex(32),'databasePassword':secrets.token_hex(24),'s3AccessKey':'testingagent','s3SecretKey':secrets.token_hex(24),'grafanaPassword':secrets.token_hex(24),'resticPassword':secrets.token_hex(32)},indent=2)+'\n')
 return json.loads(runtime.read_text())

IMAGES={'postgres':'docker.io/library/postgres:17-alpine','seaweedfs':'docker.io/chrislusf/seaweedfs:latest','openbao':'quay.io/openbao/openbao:latest','caddy':'docker.io/library/caddy:2-alpine','prometheus':'docker.io/prom/prometheus:latest','grafana':'docker.io/grafana/grafana:latest','alertmanager':'quay.io/prometheus/alertmanager:latest','node_exporter':'quay.io/prometheus/node-exporter:latest','otel':'docker.io/otel/opentelemetry-collector-contrib:latest','gatus':'ghcr.io/twin/gatus:latest','toxiproxy':'ghcr.io/shopify/toxiproxy:latest','passbolt':'docker.io/passbolt/passbolt:latest-ce-non-root','mariadb':'docker.io/library/mariadb:11.8','mailpit':'docker.io/axllent/mailpit:latest','trivy':'ghcr.io/aquasecurity/trivy:latest','node':'docker.io/library/node:24-bookworm-slim'}
SIGNOZ=json.loads((ROOT/'infra/signoz-profile.json').read_text()) if (ROOT/'infra/signoz-profile.json').exists() else {}
IMAGES.update(SIGNOZ.get('images',{}))
LOCK=ROOT/'infra/images.lock.json';pins=json.loads(LOCK.read_text()) if LOCK.exists() else {}
REQUIRED_PLATFORMS={'linux/amd64','linux/arm64'}

def registry_pin(image):
 raw=subprocess.check_output(['skopeo','inspect','--raw','docker://'+image],timeout=120)
 index=json.loads(raw)
 if index.get('mediaType') not in ('application/vnd.oci.image.index.v1+json','application/vnd.docker.distribution.manifest.list.v2+json'):
  raise ValueError('Expected a multi-platform image index: '+image)
 platforms={f"{m['platform'].get('os')}/{m['platform'].get('architecture')}" for m in index.get('manifests',[]) if m.get('platform')}
 if not REQUIRED_PLATFORMS <= platforms:
  raise ValueError('Image index must cover linux/amd64 and linux/arm64: '+image)
 repo=image.split('@',1)[0]
 if ':' in repo.rsplit('/',1)[-1]:repo=repo.rsplit(':',1)[0]
 return {'image':repo+'@sha256:'+hashlib.sha256(raw).hexdigest(),'platforms':sorted(REQUIRED_PLATFORMS)}

def resolve(names, refresh=False):
 if not refresh:
  missing=[n for n in names if not REQUIRED_PLATFORMS <= set(pins.get(n,{}).get('platforms',[]))]
  if missing:raise ValueError('Missing verified image index pins: '+', '.join(missing))
  return
 def resolve_one(name):
  requested=IMAGES[name]
  old=pins.get(name,{})
  # Keep any existing multi-architecture digest when translating a legacy lock.
  if old.get('requested')==requested and not old.get('platforms') and old.get('image'):
   try:return name,{'requested':requested,**registry_pin(old['image'])}
   except ValueError:pass
  return name,{'requested':requested,**registry_pin(requested)}
 with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
  updated=dict(pool.map(resolve_one,names))
 next_pins={**pins,**updated}
 next_pins.pop('job',None)
 stage=LOCK.with_suffix('.tmp')
 stage.write_text(json.dumps(next_pins,indent=2)+'\n')
 stage.replace(LOCK)
 pins.update(updated)

def service(name,profile,extra=None):
 return {'image':pins.get(name,{}).get('image',IMAGES[name]),'profiles':profile if isinstance(profile,list) else [profile],'restart':'unless-stopped','labels':{'testingagent.managed':'true'},**(extra or {})}
def write_config():
 s=runtime_config()
 private('coordinator-runtime.json',json.dumps({k:s[k] for k in ['adminToken','databasePassword','s3AccessKey','s3SecretKey']}))
 private('seaweed-s3.json',json.dumps({'identities':[{'name':'testingagent','credentials':[{'accessKey':s['s3AccessKey'],'secretKey':s['s3SecretKey']}],'actions':['Admin','Read','Write','List','Tagging']}]}))
 private('compose.env','\n'.join([f'TA_DATABASE_PASSWORD={s["databasePassword"]}',f'TA_GRAFANA_PASSWORD={s["grafanaPassword"]}',f'TA_PASSBOLT_DB_PASSWORD={s["databasePassword"]}'])+'\n')
 (ROOT/'infra/config/openbao.hcl').write_text('ui = true\ndisable_mlock = true\napi_addr = "http://openbao:8200"\ncluster_addr = "https://openbao:8201"\nlistener "tcp" {\n address = "0.0.0.0:8200"\n tls_disable = 1\n}\nstorage "raft" {\n path = "/openbao/data"\n node_id = "testingagent-local"\n}\n')
 private('alertmanager.yml','route:\n  receiver: testingagent\n  group_by: [alertname]\n  group_wait: 1s\n  group_interval: 5s\n  repeat_interval: 4h\nreceivers:\n  - name: testingagent\n    webhook_configs:\n      - url: http://coordinator:18401/api/v1/alerts\n        send_resolved: true\n        http_config:\n          authorization:\n            type: Bearer\n            credentials: '+s['adminToken']+'\n')
 (ROOT/'infra/config/prometheus.yml').write_text('global:\n  scrape_interval: 10s\nalerting:\n  alertmanagers:\n    - static_configs:\n        - targets: [alertmanager:9093]\nscrape_configs:\n  - job_name: testingagent\n    static_configs:\n      - targets: [coordinator:18401]\n  - job_name: host\n    static_configs:\n      - targets: [node_exporter:9100]\n')
 (ROOT/'infra/config/gatus.yml').write_text('storage:\n  type: sqlite\n  path: /data/gatus.db\nendpoints:\n  - name: coordinator\n    group: testingagent\n    url: http://coordinator:18401/health\n    interval: 10s\n    conditions: ["[STATUS] == 200"]\n  - name: pilot\n    group: testingagent\n    url: http://pilot-web:18500/health\n    interval: 10s\n    conditions: ["[STATUS] == 200"]\n')
 gatus={'storage':{'type':'sqlite','path':'/data/gatus.db'},'alerting':{'custom':{'url':'http://coordinator:18401/api/v1/alerts','method':'POST','headers':{'Authorization':'Bearer '+s['adminToken'],'Content-Type':'application/json'},'body':'{"alerts":[{"status":"[ALERT_TRIGGERED_OR_RESOLVED]","labels":{"alertname":"GatusAvailability","instance":"[ENDPOINT_NAME]"},"annotations":{"summary":"Pilot availability changed"}}]}','placeholders':{'ALERT_TRIGGERED_OR_RESOLVED':{'TRIGGERED':'firing','RESOLVED':'resolved'}}}},'endpoints':[]}
 for name,url in [('coordinator','http://coordinator:18401/health'),('pilot','http://pilot-web:18500/health')]:gatus['endpoints'].append({'name':name,'group':'testingagent','url':url,'interval':'5s','conditions':['[STATUS] == 200'],'alerts':[{'type':'custom','failure-threshold':1,'success-threshold':1,'send-on-resolved':True}]})
 private('gatus.yml',json.dumps(gatus))
 (ROOT/'infra/config/otel.yaml').write_text('receivers:\n  otlp:\n    protocols:\n      grpc:\n        endpoint: 0.0.0.0:4317\n      http:\n        endpoint: 0.0.0.0:4318\nprocessors:\n  memory_limiter:\n    check_interval: 1s\n    limit_mib: 128\n    spike_limit_mib: 32\n  batch:\n    timeout: 1s\n    send_batch_size: 128\nexporters:\n  debug:\n    verbosity: basic\nservice:\n  pipelines:\n    traces:\n      receivers: [otlp]\n      processors: [memory_limiter, batch]\n      exporters: [debug]\n    logs:\n      receivers: [otlp]\n      processors: [memory_limiter, batch]\n      exporters: [debug]\n')
 (ROOT/'infra/config/Caddyfile').write_text(':8080 {\n reverse_proxy coordinator:18401\n}\n')
 ds=ROOT/'infra/grafana/provisioning/datasources';ds.mkdir(parents=True,exist_ok=True)
 (ds/'prometheus.yaml').write_text('apiVersion: 1\ndatasources:\n  - name: Prometheus\n    uid: prometheus\n    type: prometheus\n    access: proxy\n    url: http://prometheus:9090\n    isDefault: true\n    editable: false\n')
 provision=ROOT/'infra/grafana/provisioning/dashboards';provision.mkdir(parents=True,exist_ok=True)
 (provision/'testingagent.yaml').write_text('apiVersion: 1\nproviders:\n  - name: testingagent\n    type: file\n    options:\n      path: /var/lib/grafana/dashboards\n')
 dashboards=ROOT/'infra/grafana/dashboards';dashboards.mkdir(exist_ok=True)
 panels=[]
 for i,(title,expr) in enumerate([('Jobs','testingagent_jobs'),('Open incidents','testingagent_open_incidents'),('Model spend USD','testingagent_model_spend_usd'),('Coordinator RSS','testingagent_process_rss_bytes'),('Available host memory','node_memory_MemAvailable_bytes')]):panels.append({'id':i+1,'type':'timeseries','title':title,'datasource':{'uid':'prometheus','type':'prometheus'},'gridPos':{'x':(i%2)*12,'y':(i//2)*8,'w':12,'h':8},'targets':[{'expr':expr,'refId':'A'}]})
 (dashboards/'overview.json').write_text(json.dumps({'uid':'testingagent','title':'TestingAgent operations','schemaVersion':39,'version':1,'refresh':'10s','panels':panels}))
 def vol(name,target,mode='rw'):return f'{name}:{target}:{mode}'
 services={
 'postgres':service('postgres','core',{'environment':{'POSTGRES_USER':'testingagent','POSTGRES_DB':'testingagent','POSTGRES_PASSWORD':'${TA_DATABASE_PASSWORD}'},'ports':['127.0.0.1:15432:5432'],'volumes':['postgres_data:/var/lib/postgresql/data'],'mem_limit':'384m','healthcheck':{'test':['CMD-SHELL','pg_isready -U testingagent'],'interval':'5s','timeout':'3s','retries':20}}),
 'seaweedfs':service('seaweedfs','core',{'user':'0:0','entrypoint':['/usr/bin/weed'],'command':['server','-s3','-dir=/data','-ip=seaweedfs','-ip.bind=0.0.0.0','-s3.config=/etc/seaweed/s3.json','-master.volumeSizeLimitMB=256','-volume.max=32'],'environment':{'GOMEMLIMIT':'240MiB'},'ports':['127.0.0.1:18333:8333'],'volumes':['seaweed_data:/data',mnt('./.secrets/seaweed-s3.json','/etc/seaweed/s3.json','ro',False)],'mem_limit':'384m'}),
 'openbao':service('openbao','core',{'command':['server','-config=/etc/openbao/config.hcl'],'ports':['127.0.0.1:18200:8200'],'volumes':['bao_data:/openbao/data',mnt('./infra/config/openbao.hcl','/etc/openbao/config.hcl','ro',False)],'mem_limit':'192m'}),
 'coordinator':{'build':{'context':'.','dockerfile':'Containerfile'},'image':'localhost/testingagent-coordinator:0.1.0','profiles':['app'],'restart':'unless-stopped','ports':['127.0.0.1:18401:18401'],'environment':{'HOST':'0.0.0.0','PORT':'18401','TESTINGAGENT_ROOT':'/app','DATABASE_URL':'postgresql://testingagent:${TA_DATABASE_PASSWORD}@postgres:5432/testingagent','S3_ENDPOINT':'http://seaweedfs:8333','BAO_ADDR':'http://openbao:8200','PUBLIC_URL':'${TA_PUBLIC_URL:-http://127.0.0.1:18401}','ALLOWED_ORIGINS':'${TA_ALLOWED_ORIGINS:-}'},'volumes':[mnt('./.secrets/coordinator-runtime.json','/app/.secrets/runtime.json','ro'),mnt('./.secrets/bao-app-token','/app/.secrets/bao-app-token','ro'),mnt('./.state','/app/.state','rw'),mnt('./targets','/app/targets','rw'),mnt('./docs/fleet/handoffs','/app/docs/fleet/handoffs','ro')],'cap_drop':['ALL'],'security_opt':['no-new-privileges:true'],'read_only':True,'mem_limit':'384m','labels':{'testingagent.managed':'true'}},
 'pilot-web':service('node','app',{'command':['node','server.mjs'],'working_dir':'/workspace','environment':{'HOST':'0.0.0.0','PORT':'18500'},'volumes':[mnt('./.state/pilots/web','/workspace','ro')],'mem_limit':'96m'}),
 'caddy':service('caddy','app',{'ports':['127.0.0.1:18400:8080'],'volumes':[mnt('./infra/config/Caddyfile','/etc/caddy/Caddyfile','ro',False)],'mem_limit':'64m'}),
 'prometheus':service('prometheus','metrics',{'volumes':[mnt('./infra/config/prometheus.yml','/etc/prometheus/prometheus.yml','ro',False),'prometheus_data:/prometheus'],'ports':['127.0.0.1:19090:9090'],'command':['--config.file=/etc/prometheus/prometheus.yml','--storage.tsdb.retention.time=2d'],'mem_limit':'384m'}),
 'grafana':service('grafana','metrics',{'environment':{'GF_SECURITY_ADMIN_USER':'admin','GF_SECURITY_ADMIN_PASSWORD':'${TA_GRAFANA_PASSWORD}','GF_USERS_ALLOW_SIGN_UP':'false'},'volumes':['grafana_data:/var/lib/grafana',mnt('./infra/grafana/provisioning','/etc/grafana/provisioning','ro',False),mnt('./infra/grafana/dashboards','/var/lib/grafana/dashboards','ro',False)],'ports':['127.0.0.1:13000:3000'],'mem_limit':'256m'}),
 'alertmanager':service('alertmanager','metrics',{'user':'0:0','volumes':[mnt('./.secrets/alertmanager.yml','/etc/alertmanager/alertmanager.yml','ro')],'ports':['127.0.0.1:19093:9093'],'mem_limit':'96m'}),
 'gatus':service('gatus',['metrics','health'],{'user':'0:0','volumes':[mnt('./.secrets/gatus.yml','/config/config.yaml','ro'),'gatus_data:/data'],'ports':['127.0.0.1:18480:8080'],'mem_limit':'96m'}),
 'otel':service('otel','telemetry',{'command':['--config=/etc/otel/config.yaml'],'volumes':[mnt('./infra/config/otel.yaml','/etc/otel/config.yaml','ro',False)],'ports':['127.0.0.1:14317:4317','127.0.0.1:14318:4318'],'mem_limit':'192m'}),
 'toxiproxy':service('toxiproxy','resilience',{'ports':['127.0.0.1:18474:8474','127.0.0.1:18501:18501'],'mem_limit':'64m'}),
 'mariadb':service('mariadb','sharing',{'environment':{'MARIADB_ROOT_PASSWORD':'${TA_PASSBOLT_DB_PASSWORD}','MARIADB_DATABASE':'passbolt','MARIADB_USER':'passbolt','MARIADB_PASSWORD':'${TA_PASSBOLT_DB_PASSWORD}'},'volumes':['passbolt_db:/var/lib/mysql'],'mem_limit':'384m'}),
 'passbolt':service('passbolt','sharing',{'environment':{'APP_FULL_BASE_URL':'http://127.0.0.1:18481','DATASOURCES_DEFAULT_HOST':'mariadb','DATASOURCES_DEFAULT_USERNAME':'passbolt','DATASOURCES_DEFAULT_PASSWORD':'${TA_PASSBOLT_DB_PASSWORD}','DATASOURCES_DEFAULT_DATABASE':'passbolt','EMAIL_TRANSPORT_DEFAULT_HOST':'mailpit','EMAIL_TRANSPORT_DEFAULT_PORT':'1025','PASSBOLT_SSL_FORCE':'false'},'volumes':['passbolt_gpg:/etc/passbolt/gpg','passbolt_jwt:/etc/passbolt/jwt'],'ports':['127.0.0.1:18481:8080'],'mem_limit':'384m','depends_on':['mariadb','mailpit']}),
 'mailpit':service('mailpit',['sharing','mail-test'],{'ports':['127.0.0.1:18025:8025','127.0.0.1:11025:1025'],'mem_limit':'64m'})}
 user=bind_mount_user()
 if user:services['coordinator']['user']=user
 if build_network():services['coordinator']['build']['network']=build_network()
 if sys.platform=='linux':
  options={'command':['--path.rootfs=/host'],'volumes':['/:/host:ro,rslave'],'ports':['127.0.0.1:19100:9100'],'mem_limit':'64m'}
  if selinux_enforcing():options['security_opt']=['label=disable']
  services['node_exporter']=service('node_exporter','metrics',options)
 # D-42: the shared folder T3 Code reads (created only by scripts/host/ta-share-setup.sh). Mounted when it exists.
 share=pathlib.Path(os.environ.get('TA_SHARE_DIR','/srv/testingagent-share'))
 if share.is_absolute() and share.is_dir():
  services['coordinator']['volumes'].append(mnt(str(share),'/srv/testingagent-share','rw'));services['coordinator']['environment']['TA_SHARE_DIR']='/srv/testingagent-share'
 compose={'name':'testingagent','services':services,'volumes':{n:{} for n in ['postgres_data','seaweed_data','bao_data','prometheus_data','grafana_data','gatus_data','passbolt_db','passbolt_gpg','passbolt_jwt']}}
 for name,svc in SIGNOZ.get('services',{}).items():
  key=svc.get('imageKey') or ('signoz_'+name.replace('-','_'));compose['services'][name]={k:v for k,v in svc.items() if k!='imageKey'} | {'image':pins.get(key,{}).get('image',IMAGES[key])}
 compose['volumes'].update(SIGNOZ.get('volumes',{}));compose['networks']=SIGNOZ.get('networks',{})
 (ROOT/'compose.yaml').write_text(json.dumps(compose,indent=2)+'\n')
def compose(*args):
 return subprocess.run([*compose_command(),'--project-name','testingagent','--env-file',str(SECRETS/'compose.env'),'-f',str(ROOT/'compose.yaml'),*args],cwd=ROOT,env=compose_env(),check=True)
if __name__=='__main__':
 command=sys.argv[1] if len(sys.argv)>1 else 'core'
 if command=='resolve':resolve(sys.argv[2:] or list(IMAGES), refresh=True)
 elif command=='config':write_config();compose('config','--quiet')
 elif command in ['core','metrics','telemetry','sharing','resilience','signoz','health','mail-test']:
  names={'core':['postgres','seaweedfs','openbao'],'metrics':['prometheus','grafana','alertmanager','node_exporter','gatus'],'telemetry':['otel'],'sharing':['mariadb','passbolt','mailpit'],'resilience':['toxiproxy'],'signoz':list(SIGNOZ.get('services',{})),'health':['gatus'],'mail-test':['mailpit']}[command]
  if command=='metrics' and sys.platform!='linux':names.remove('node_exporter')
  if command!='core':
   # Lean single-service profiles (gatus 96 MiB, mailpit 64 MiB) need far less headroom than the bundled ones.
   need={'signoz':4*1024**3,'health':256*1024**2,'mail-test':192*1024**2}.get(command,1536*1024*1024)
   if available_memory_bytes()<need:raise SystemExit('Insufficient available memory for another profile; stop a TestingAgent heavy profile first')
  resolve(list(SIGNOZ['images']) if command=='signoz' else names);write_config()
  # Docker leaves a new volume owned by root when the image has no such directory; OpenBao runs unprivileged. Podman chowns it itself.
  if command=='core' and container_engine()=='docker':compose('--profile','core','run','--rm','--no-deps','--user','0:0','--entrypoint','chown','openbao','openbao:openbao','/openbao/data')
  compose('--profile',command,'up','-d',*names)
 elif command=='app':write_config();compose('--profile','app','up','-d','--build','coordinator','caddy','pilot-web')
 elif command=='down':write_config();compose('--profile','*','down')
 elif command=='stop':write_config();compose('stop',*sys.argv[2:])
