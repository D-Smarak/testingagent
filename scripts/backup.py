#!/usr/bin/env python3
"""Encrypted local restore validation. This is not an off-site backup."""
import pathlib,json,subprocess,os,sys,hashlib,datetime
R=pathlib.Path(__file__).resolve().parents[1];S=R/'.state';K=R/'.secrets';B=R/'.tools/bin';stage=S/'backup-stage';stage.mkdir(exist_ok=True)
secrets=json.loads((K/'runtime.json').read_text());password=K/'restic-password';password.write_text(secrets['resticPassword']);password.chmod(0o600)
env={**os.environ,'RESTIC_REPOSITORY':str(S/'restic-repository'),'RESTIC_PASSWORD_FILE':str(password)}
def run(args,**kw):return subprocess.run([str(x) for x in args],check=True,env=env,**kw)
with (stage/'database.sql').open('wb') as f:run(['podman','exec','testingagent-postgres-1','pg_dump','-U','testingagent','--clean','--if-exists','testingagent'],stdout=f)
# Preserve original local evidence spool and download every available object using the S3 adapter.
run([R/'node_modules/.bin/tsx',R/'scripts/export-artifacts.ts',stage/'artifacts'])
(stage/'marker.txt').write_text('TestingAgent encrypted backup restore probe\n')
if not (S/'restic-repository/config').exists():run([B/'restic','init'])
run([B/'restic','backup',stage,'--tag','testingagent'])
run([B/'restic','check','--read-data'])
result={'time':datetime.datetime.now(datetime.timezone.utc).isoformat(),'snapshot':True,'integrity':True,'offsite':False}
if '--restore-check' in sys.argv:
 dest=S/'restore-check';dest.mkdir(exist_ok=True);run([B/'restic','restore','latest','--target',dest])
 restored=dest/str(stage).lstrip('/')
 assert (restored/'marker.txt').read_bytes()==(stage/'marker.txt').read_bytes()
 # Restore SQL into an isolated disposable database, never overwrite the running coordinator database.
 run(['podman','exec','testingagent-postgres-1','createdb','-U','testingagent','testingagent_restore_check'])
 try:
  with (restored/'database.sql').open('rb') as f:run(['podman','exec','-i','testingagent-postgres-1','psql','-U','testingagent','-d','testingagent_restore_check','-v','ON_ERROR_STOP=1'],stdin=f,stdout=subprocess.DEVNULL)
  run(['podman','exec','testingagent-postgres-1','psql','-U','testingagent','-d','testingagent_restore_check','-c','SELECT count(*) FROM projects'])
 finally:run(['podman','exec','testingagent-postgres-1','dropdb','-U','testingagent','testingagent_restore_check'])
 for f in (stage/'artifacts').rglob('*'):
  if f.is_file():assert hashlib.sha256(f.read_bytes()).digest()==hashlib.sha256((restored/f.relative_to(stage)).read_bytes()).digest()
 result['restore']=True
(S/'backup-result.json').write_text(json.dumps(result,indent=2)+'\n');print(json.dumps(result))
