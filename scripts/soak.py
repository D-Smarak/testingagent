#!/usr/bin/env python3
import pathlib,time,json,subprocess,urllib.request,os,signal
R=pathlib.Path(__file__).resolve().parents[1];S=R/'.state';P=S/'reports';P.mkdir(exist_ok=True)
(S/'soak.pid').write_text(str(os.getpid()));start=time.time();rows=[]
while time.time()-start<1800:
 row={'elapsedSeconds':round(time.time()-start),'time':time.time()}
 try:
  with urllib.request.urlopen('http://127.0.0.1:18401/metrics',timeout=5) as r:row['metrics']=r.read().decode()
  row['containers']=json.loads(subprocess.check_output(['podman','stats','--no-stream','--format','json'],timeout=15));row['containers']=[x for x in row['containers'] if x.get('name','').startswith('testingagent')]
  for name in ['worker']:
   pid=int((S/(name+'.pid')).read_text());row[name+'RssKiB']=int(next(x.split()[1] for x in pathlib.Path('/proc',str(pid),'status').read_text().splitlines() if x.startswith('VmRSS:')))
 except Exception as e:row['error']=str(e)
 rows.append(row);(P/'soak.json').write_text(json.dumps({'complete':False,'samples':rows},indent=2));time.sleep(30)
# A capped RSS trend alone does not demonstrate all service stability; retain samples for review.
errors=sum('error' in r for r in rows);(P/'soak.json').write_text(json.dumps({'complete':True,'durationSeconds':time.time()-start,'errors':errors,'samples':rows},indent=2))
