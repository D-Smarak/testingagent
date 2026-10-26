#!/usr/bin/env python3
import pathlib,json,hashlib,subprocess
R=pathlib.Path(__file__).resolve().parents[1];p=R/'infra/images.lock.json';v=json.loads(p.read_text());source=hashlib.sha256((R/'Containerfile.job').read_bytes()).hexdigest();prior=v.get('job',{})
if prior.get('sourceSha256')!=source or subprocess.run(['podman','image','exists',prior.get('image','missing')]).returncode:
 subprocess.run(['podman','build','--memory=512m','-t','localhost/testingagent-job:0.1.0','-f','Containerfile.job','.'],cwd=R,check=True)
image=json.loads(subprocess.check_output(['podman','image','inspect','localhost/testingagent-job:0.1.0']))[0];v['job']={'requested':'localhost/testingagent-job:0.1.0','image':image['Id'],'id':image['Id'],'builtFrom':'Containerfile.job','sourceSha256':source};p.write_text(json.dumps(v,indent=2)+'\n');print('Restricted job image ready')
