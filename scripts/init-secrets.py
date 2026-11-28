#!/usr/bin/env python3
import json,os,pathlib,re,urllib.request,urllib.error,time
ROOT=pathlib.Path(__file__).resolve().parents[1];D=ROOT/'.secrets';URL='http://127.0.0.1:18200/v1/'
D.mkdir(mode=0o700,exist_ok=True);D.chmod(0o700)
def write(name,value):
 p=D/name
 fd=os.open(p,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600)
 with os.fdopen(fd,'w',encoding='utf-8') as f:f.write(value)
 p.chmod(0o600)
def call(method,p,data=None,token=None):
 body=json.dumps(data).encode() if data is not None else None
 headers={'Content-Type':'application/json'}
 if token:headers['X-Vault-Token']=token
 req=urllib.request.Request(URL+p,data=body,method=method,headers=headers)
 safe_retry=method=='GET' or (method=='PUT' and p.startswith('sys/policies/'))
 for attempt in range(30 if safe_retry else 1):
  try:
   with urllib.request.urlopen(req,timeout=15) as r:return json.load(r) if r.status!=204 else {}
  except urllib.error.HTTPError as e:
   if e.code==204:return {}
   if safe_retry and e.code in [429,500,502,503] and attempt<29:time.sleep(.5);continue
   raise RuntimeError('OpenBao '+p+' returned HTTP '+str(e.code)) from None

for _ in range(30):
 try:status=call('GET','sys/init');break
 except Exception:time.sleep(1)
else:raise SystemExit('OpenBao did not become reachable')
bundle=D/'bao-recovery.json'
if not status['initialized']:
 result=call('PUT','sys/init',{'secret_shares':1,'secret_threshold':1});write(bundle.name,json.dumps(result,indent=2)+'\n')
if not bundle.exists():raise SystemExit('OpenBao is initialized but local recovery material is missing; refusing to reinitialize')
recovery=json.loads(bundle.read_text());root_token=recovery['root_token']
if call('GET','sys/seal-status')['sealed']:
 call('PUT','sys/unseal',{'key':recovery['keys'][0]})
for _ in range(60):
 try:
  call('GET','sys/health');break
 except (RuntimeError,urllib.error.URLError):time.sleep(.5)
else:raise SystemExit('OpenBao is unsealed but its active storage is not ready; resume testingagent up after checking its logs')
mounts=call('GET','sys/mounts',token=root_token)
if 'secret/' not in mounts:call('POST','sys/mounts/secret',{'type':'kv','options':{'version':'2'}},root_token)
policy='path "secret/data/providers/openrouter" { capabilities = ["read"] }\npath "secret/data/providers/gemini" { capabilities = ["read"] }\npath "secret/data/providers/explabs" { capabilities = ["read"] }\npath "secret/data/providers/codemagic" { capabilities = ["read"] }\npath "secret/data/testingagent/*" { capabilities = ["create", "read", "update", "delete"] }\npath "secret/metadata/testingagent/*" { capabilities = ["read", "delete"] }\n'
call('PUT','sys/policies/acl/testingagent-app',{'policy':policy},root_token)
app_token=D/'bao-app-token'
# Periodic tokens can be renewed indefinitely (the coordinator renews every 12h), unlike a ttl token whose
# max TTL caps renewal at ~32 days. A legacy non-periodic token is replaced in place and revoked.
def periodic_token():
 return call('POST','auth/token/create',{'policies':['testingagent-app'],'period':'168h','renewable':True,'display_name':'testingagent-local','no_parent':True},root_token)['auth']['client_token']
if app_token.exists():
 old=app_token.read_text().strip()
 try:
  info=call('GET','auth/token/lookup-self',token=old)['data']
  if not info.get('period'):
   write(app_token.name,periodic_token()+'\n')
   call('POST','auth/token/revoke',{'token':old},root_token)
   print('OpenBao app token migrated to a periodic token; previous token revoked')
  else:call('POST','auth/token/renew-self',{},old)
 except RuntimeError:app_token.unlink()
if not app_token.exists():write(app_token.name,periodic_token()+'\n')
keyfile=D/'openrouter.key'
if keyfile.exists():
 key=keyfile.read_text().strip()
 if '\n' in key or not key.startswith('sk-'):raise SystemExit('OpenRouter file must contain one API key, not an environment assignment')
 call('POST','secret/data/providers/openrouter',{'data':{'apiKey':key}},root_token);keyfile.chmod(0o600)
 print('OpenRouter credential imported into persistent OpenBao; value not displayed')
else:print('OpenRouter credential missing; live calls remain unavailable')
# Second free provider (Google AI Studio). The file holds one API key; it is validated by shape only and never printed.
gemini=D/'gemini.key'
if gemini.exists():
 key=gemini.read_text().strip()
 if '\n' in key or '=' in key or not (key.startswith('AIza') or key.startswith('AQ.')) or not 30<=len(key)<=120 or not re.fullmatch(r'[A-Za-z0-9._-]+',key):raise SystemExit('Gemini key file must contain one Google AI Studio API key, not an environment assignment')
 call('POST','secret/data/providers/gemini',{'data':{'apiKey':key}},root_token);gemini.chmod(0o600)
 print('Google AI Studio credential imported into persistent OpenBao; value not displayed')
else:print('Google AI Studio credential not present; the second free provider stays unavailable')
# Third free provider (Experiential Labs, 1M free tokens/day UTC). Validated by shape only and never printed.
explabs=D/'explabs.key'
if explabs.exists():
 key=explabs.read_text().strip()
 if '\n' in key or '=' in key or not key.startswith('xpl_') or not 20<=len(key)<=200 or not re.fullmatch(r'[A-Za-z0-9._-]+',key):raise SystemExit('Experiential Labs key file must contain one xpl_ API key, not an environment assignment')
 call('POST','secret/data/providers/explabs',{'data':{'apiKey':key}},root_token);explabs.chmod(0o600)
 print('Experiential Labs credential imported into persistent OpenBao; value not displayed')
else:print('Experiential Labs credential not present; the third free provider stays unavailable')
# Temporary remote macOS iOS build helper (Codemagic, until local Mac mini arrives). Value is never printed.
codemagic=D/'codemagic.key'
if codemagic.exists():
 key=codemagic.read_text().strip()
 if '\n' in key or '=' in key or not 20<=len(key)<=120 or not re.fullmatch(r'[A-Za-z0-9._-]+',key):raise SystemExit('Codemagic key file must contain one API token, not an environment assignment')
 call('POST','secret/data/providers/codemagic',{'data':{'apiKey':key}},root_token);codemagic.chmod(0o600)
 print('Codemagic credential imported into persistent OpenBao; value not displayed')
else:print('Codemagic credential not present; temporary remote iOS build helper stays inactive')
call('POST','secret/data/testingagent/bootstrap',{'data':{'value':'synthetic-roundtrip'}},root_token)
assert call('GET','secret/data/testingagent/bootstrap',token=app_token.read_text().strip())['data']['data']['value']=='synthetic-roundtrip'
try:
 call('GET','sys/policies/acl',token=app_token.read_text().strip())
 raise SystemExit('Scoped token unexpectedly has administrative policy access')
except RuntimeError:pass
print('OpenBao persistent initialization, scoped secret roundtrip and administrative denial passed')
