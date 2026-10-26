#!/usr/bin/env python3
import json,pathlib,subprocess,os,re
R=pathlib.Path(__file__).resolve().parents[1];K=R/'.secrets';D=R/'.state/integration-evidence';cli=R/'.tools/bin/passbolt'
configs={}
for name in ['alpha','beta']:
 cred=json.loads((K/('passbolt-'+name+'.json')).read_text());config=K/('passbolt-'+name+'-cli.json')
 if not config.exists():config.write_text(json.dumps({'serverAddress':'http://127.0.0.1:18481','userPrivateKey':cred['privateKey'],'userPassword':cred['password']}));config.chmod(0o600)
 configs[name]=config
 def verify():
  r=subprocess.run([cli,'--config',config,'verify'],capture_output=True,text=True,timeout=30)
  if r.returncode:raise RuntimeError('Passbolt server verification failed: '+r.stderr[:300])
 verify()
def run(name,*args):
 r=subprocess.run([str(cli),'--config',str(configs[name]),*args],capture_output=True,text=True,timeout=60)
 if r.returncode:raise RuntimeError('Passbolt '+args[0]+' failed: '+r.stderr[:400])
 return r.stdout
out=run('alpha','create','resource','--name','TestingAgent synthetic shared secret','--username','pilot','--password','synthetic-demo-value','--type','password-and-description')
match=re.search(r'[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}',out)
if not match:raise RuntimeError('No resource identifier returned')
id=match[0];beta=json.loads((K/'passbolt-beta.json').read_text())
# Before sharing, beta must not have access.
denied=subprocess.run([str(cli),'--config',str(configs['beta']),'get','resource','--id',id],capture_output=True,text=True,timeout=60)
assert denied.returncode!=0,'Unshared resource unexpectedly readable'
run('alpha','share','resource','--id',id,'--user',beta['id'],'--type','1')
received=run('beta','get','resource','--id',id,'--json');assert 'synthetic-demo-value' in received,'Shared secret decryption failed'
result={'resourceId':id,'accounts':2,'serverVerification':True,'unsharedReadDenied':True,'sharedReadAndDecryption':True,'syntheticDataOnly':True};(D/'passbolt-result.json').write_text(json.dumps(result,indent=2));print(json.dumps(result))
