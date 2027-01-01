#!/usr/bin/env python3
"""Exact-value scan; emit only filenames and credential labels, never values."""
import gzip,pathlib,json
R=pathlib.Path(__file__).resolve().parents[1];K=R/'.secrets';secrets={}
runtime=json.loads((K/'runtime.json').read_text())
for k in ['adminToken','databasePassword','s3SecretKey','grafanaPassword','resticPassword']:secrets[k]=runtime[k].encode()
for filename in ['openrouter.key','gemini.key','bao-app-token']:
 p=K/filename
 if p.exists():secrets[filename]=p.read_bytes().strip()
p=K/'worker.json'
if p.exists():secrets['workerToken']=json.loads(p.read_text())['token'].encode()
import subprocess
found=[];checked=0
# Evidence folders, plus every tracked or untracked-but-not-ignored file of the working tree (what a commit could carry).
tree=[R/f for f in subprocess.run(['git','ls-files','-co','--exclude-standard'],cwd=R,capture_output=True,text=True,check=True).stdout.splitlines()]
candidates=[p for folder in ['spool','reports','logs'] for p in (R/'.state'/folder).rglob('*')]+tree
for p in candidates:
  if not p.is_file() or '.secrets' in p.parts:continue
  checked+=1;data=p.read_bytes()
  if p.name.endswith('.json.gz'):data+=b'\n'+gzip.decompress(data)  # old recordings are kept compressed; a damaged one stops the check
  for label,value in secrets.items():
   if len(value)>12 and value in data:found.append({'file':str(p.relative_to(R)),'credential':label})
result={'status':'pass' if not found else 'fail','filesScanned':checked,'workingTreeFiles':len(tree),'findings':found};(R/'.state/reports/credential-leak-check.json').write_text(json.dumps(result,indent=2));print(json.dumps(result));raise SystemExit(bool(found))
