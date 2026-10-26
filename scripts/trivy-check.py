#!/usr/bin/env python3
import pathlib,json,subprocess,os
R=pathlib.Path(__file__).resolve().parents[1];D=R/'.state/integration-evidence';D.mkdir(exist_ok=True);pins=json.loads((R/'infra/images.lock.json').read_text());trivy=pins['trivy']['image'];node=pins.get('job',pins['node'])['image'];fixture=D/'trivy-fixture';fixture.mkdir(exist_ok=True);(fixture/'Dockerfile').write_text('FROM node:24\nUSER root\nEXPOSE 22\n')
cache=R/'.state/trivy-cache';cache.mkdir(exist_ok=True)
def run(args):return subprocess.run(['podman','run','--rm','--memory=768m','-v',str(cache)+':/root/.cache:Z','-v',str(D)+':/evidence:Z',trivy,*args],capture_output=True,text=True,timeout=600)
a=run(['config','--format','json','--output','/evidence/trivy-config.json','/evidence/trivy-fixture']);assert a.returncode==0,a.stderr[-1500:];v=json.loads((D/'trivy-config.json').read_text());findings=sum(len(r.get('Misconfigurations',[])) for r in v['Results']);assert findings>0
image=D/'scan-image.tar'
if not image.exists():subprocess.run(['podman','save','-o',str(image),node],check=True,stdout=subprocess.DEVNULL)
b=run(['image','--input','/evidence/scan-image.tar','--scanners','vuln,secret','--severity','HIGH,CRITICAL','--format','json','--output','/evidence/trivy-image.json']);assert b.returncode==0,b.stderr[-1500:];v=json.loads((D/'trivy-image.json').read_text());vulns=sum(len(r.get('Vulnerabilities',[])) for r in v.get('Results',[]));result={'configFindings':findings,'imageScanned':node,'highCriticalVulnerabilities':vulns,'note':'Integration exercise success does not mean the scanned image has no findings'};(D/'trivy-result.json').write_text(json.dumps(result,indent=2));print(json.dumps(result));image.unlink()
