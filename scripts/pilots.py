#!/usr/bin/env python3
import pathlib,shutil,subprocess,json,sys
ROOT=pathlib.Path(__file__).resolve().parents[1];BASE=ROOT/'.state/pilots';BASE.mkdir(parents=True,exist_ok=True)
for name in ['web','android']:
 dest=BASE/name
 if (dest/'.git').exists():continue
 if dest.exists() and any(dest.iterdir()):raise SystemExit('Managed pilot directory is nonempty but has no Git metadata: '+str(dest))
 shutil.copytree(ROOT/'fixtures'/name,dest,dirs_exist_ok=True)
 if name=='web':
  for f in ['check.mjs','unit-check.mjs']:(dest/f).unlink()
 else:(dest/'check.yaml').unlink()
 (dest/'.gitignore').write_text('build/\n*.log\n')
 for cmd in [['git','init','-b','main'],['git','config','user.name','TestingAgent Pilot'],['git','config','user.email','pilot@testingagent.invalid'],['git','add','.'],['git','commit','-m','Initialize intentionally defective pilot source']]:subprocess.run(cmd,cwd=dest,check=True,stdout=subprocess.DEVNULL)
 print('Initialized '+name+' pilot repository')
