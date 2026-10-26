#!/usr/bin/env python3
"""Exact-value scan; emit only filenames and credential labels, never values."""
import pathlib,json
R=pathlib.Path(__file__).resolve().parents[1];K=R/'.secrets';secrets={}
runtime=json.loads((K/'runtime.json').read_text())
for k in ['adminToken','databasePassword','s3SecretKey','grafanaPassword','resticPassword']:secrets[k]=runtime[k].encode()
for filename in ['openrouter.key','bao-app-token']:
 p=K/filename
 if p.exists():secrets[filename]=p.read_bytes().strip()
p=K/'worker.json'
if p.exists():secrets['workerToken']=json.loads(p.read_text())['token'].encode()
found=[];checked=0
for folder in ['spool','reports','logs']:
 for p in (R/'.state'/folder).rglob('*'):
  if not p.is_file():continue
  checked+=1;data=p.read_bytes()
  for label,value in secrets.items():
   if len(value)>12 and value in data:found.append({'file':str(p.relative_to(R)),'credential':label})
result={'status':'pass' if not found else 'fail','filesScanned':checked,'findings':found};(R/'.state/reports/credential-leak-check.json').write_text(json.dumps(result,indent=2));print(json.dumps(result));raise SystemExit(bool(found))
