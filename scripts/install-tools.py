#!/usr/bin/env python3
import bz2,concurrent.futures,hashlib,json,os,pathlib,re,shutil,tarfile,tempfile,urllib.request,zipfile
ROOT=pathlib.Path(__file__).resolve().parents[1];TOOLS=ROOT/'.tools';BIN=TOOLS/'bin';STATE=ROOT/'.state'
for p in [TOOLS,BIN,STATE,TOOLS/'downloads']:p.mkdir(parents=True,exist_ok=True)
manifest=STATE/'native-tools.json';records=json.loads(manifest.read_text()) if manifest.exists() else {}
pins=json.loads((ROOT/'infra/native-tools.lock.json').read_text()) if (ROOT/'infra/native-tools.lock.json').exists() else {}
SPECS={
'uv':('astral-sh/uv',r'^uv-x86_64-unknown-linux-gnu.tar.gz$'),
'caddy':('caddyserver/caddy',r'linux_amd64.tar.gz$'),
'rclone':('rclone/rclone',r'linux-amd64.zip$'),
'restic':('restic/restic',r'linux_amd64.bz2$'),
'sops':('getsops/sops',r'linux.amd64$'),
'age':('FiloSottile/age',r'linux-amd64.tar.gz$'),
'gitleaks':('gitleaks/gitleaks',r'linux_x64.tar.gz$'),
'k6':('grafana/k6',r'linux-amd64.tar.gz$'),
'passbolt':('passbolt/go-passbolt-cli',r'linux_amd64.tar.gz$'),
'maestro':('mobile-dev-inc/Maestro',r'^maestro.zip$'),
'scrcpy':('Genymobile/scrcpy',r'linux-x86_64.*tar.gz$'),
}
def get(url):
 req=urllib.request.Request(url,headers={'User-Agent':'TestingAgent-bootstrap'})
 with urllib.request.urlopen(req,timeout=90) as r:return r.read()
def install(item):
 name,(repo,pattern)=item
 try:
  if records.get(name,{}).get('status')=='installed' and (BIN/name).exists():return name,records[name]
  release=json.loads(get(f'https://api.github.com/repos/{repo}/releases/tags/'+pins[name]['version'])) if name in pins and 'version' in pins[name] else json.loads(get(f'https://api.github.com/repos/{repo}/releases/latest'))
  candidates=[a for a in release['assets'] if re.search(pattern,a['name']) and not any(x in a['name'] for x in ['.sha256','.sig','.pem','.sbom'])]
  if not candidates:raise RuntimeError('No matching release asset: '+', '.join(a['name'] for a in release['assets'])[:600])
  asset=candidates[0];target=TOOLS/'downloads'/asset['name'];data=get(asset['browser_download_url']);target.write_bytes(data);sha=hashlib.sha256(data).hexdigest()
  if name in pins and sha!=pins[name]['sha256']:raise RuntimeError('Pinned archive checksum mismatch')
  dest=TOOLS/name;dest.mkdir(exist_ok=True)
  if asset['name'].endswith('.tar.gz'):
   with tarfile.open(target) as archive:archive.extractall(dest,filter='data')
  elif asset['name'].endswith('.zip'):
   with zipfile.ZipFile(target) as archive:archive.extractall(dest)
  elif asset['name'].endswith('.bz2'):(dest/name).write_bytes(bz2.decompress(data))
  else:(dest/name).write_bytes(data)
  wanted={'passbolt':['passbolt','go-passbolt-cli'],'age':['age','age-keygen'],'uv':['uv','uvx']}.get(name,[name])
  for executable in wanted:
   found=next((p for p in dest.rglob(executable) if p.is_file()),None)
   if found:
    found.chmod(0o755);link=BIN/executable
    if link.exists() or link.is_symlink():link.unlink()
    link.symlink_to(found)
  if name=='passbolt' and not (BIN/'passbolt').exists():
   if (BIN/'go-passbolt-cli').exists():(BIN/'passbolt').symlink_to(BIN/'go-passbolt-cli')
  if name=='maestro':
   for p in dest.rglob('*'):
    if p.is_file() and (p.parent.name=='bin' or p.name.endswith('.sh')):p.chmod(0o755)
  if not (BIN/name).exists():raise RuntimeError('Executable not found after extraction')
  print(name+' installed '+release['tag_name'],flush=True)
  return name,{'status':'installed','version':release['tag_name'],'url':asset['browser_download_url'],'sha256':sha,'executable':str(BIN/name)}
 except Exception as e:
  print(name+' failed: '+str(e),flush=True);return name,{'status':'failed','error':str(e)}
with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
 for name,value in pool.map(install,SPECS.items()):records[name]=value;manifest.write_text(json.dumps(records,indent=2)+'\n')
# Use a portable JVM; leave Fedora's system Java unchanged.
jdk=TOOLS/'jdk17'
if not (jdk/'bin/java').exists():
 try:
  data=get(pins['jdk17']['url']);
  if hashlib.sha256(data).hexdigest()!=pins['jdk17']['sha256']:raise RuntimeError('Pinned JDK checksum mismatch')
  archive=TOOLS/'downloads/jdk17.tar.gz';archive.write_bytes(data)
  temp=TOOLS/'jdk-extract';temp.mkdir(exist_ok=True)
  with tarfile.open(archive) as tar:tar.extractall(temp,filter='data')
  home=next(p.parent.parent for p in temp.rglob('bin/java'))
  shutil.move(str(home),jdk)
  records['jdk17']={'status':'installed','sha256':hashlib.sha256(data).hexdigest(),'executable':str(jdk/'bin/java')}
 except Exception as e:records['jdk17']={'status':'failed','error':str(e)}
 manifest.write_text(json.dumps(records,indent=2)+'\n')

if any(v.get('status')!='installed' for v in records.values()):raise SystemExit('One or more managed tools are unavailable; see .state/native-tools.json')
