#!/usr/bin/env python3
"""Build only the tiny authorized pilot using official Android SDK build tools."""
import os,pathlib,re,secrets,shutil,subprocess,sys,zipfile
from xml.etree import ElementTree
from platform_utils import android_sdk, resolve_java_home
ROOT=pathlib.Path(__file__).resolve().parents[1];SOURCE=pathlib.Path(sys.argv[1]).resolve() if len(sys.argv)>1 else pathlib.Path.cwd()
if not (SOURCE/'AndroidManifest.xml').exists():raise SystemExit('Android pilot manifest missing')
if ElementTree.parse(SOURCE/'AndroidManifest.xml').getroot().get('package') != 'internal.testingagent.pilot':raise SystemExit('Unauthorized Android package')
SDK=android_sdk();JAVA_HOME=resolve_java_home();ANDROID=SDK/'platforms/android-35/android.jar';BUILD=SOURCE/'build'
if not JAVA_HOME:raise SystemExit('Install JDK 17 or configure JAVA_HOME')
JAVA=JAVA_HOME/'bin'
build_tools=SDK/'build-tools'
versions=sorted((p for p in build_tools.glob('*') if re.fullmatch(r'\d+\.\d+\.\d+',p.name)),key=lambda p:tuple(map(int,p.name.split('.'))),reverse=True)
TOOLS=next((p for p in versions if all((p/tool).is_file() for tool in ('aapt2','d8','zipalign','apksigner'))),None)
if not TOOLS or not ANDROID.is_file():raise SystemExit('Android SDK needs Android 35 and compatible build-tools')
if BUILD.exists():shutil.rmtree(BUILD)
for p in [BUILD,BUILD/'classes',BUILD/'dex']:p.mkdir(exist_ok=True)
env=os.environ.copy();env['JAVA_HOME']=str(JAVA.parent);env['PATH']=str(JAVA)+os.pathsep+env.get('PATH','')
def call(args):
 result=subprocess.run([str(x) for x in args],env=env,text=True,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
 if result.returncode:raise RuntimeError(result.stderr or result.stdout or 'Android build command failed')
call([JAVA/'javac','--release','8','-classpath',ANDROID,'-d',BUILD/'classes',*SOURCE.glob('src/**/*.java')])
call([TOOLS/'aapt2','link','-o',BUILD/'resources.apk','-I',ANDROID,'--manifest',SOURCE/'AndroidManifest.xml'])
call([TOOLS/'d8','--lib',ANDROID,'--min-api','26','--output',BUILD/'dex',*list((BUILD/'classes').rglob('*.class'))])
shutil.copyfile(BUILD/'resources.apk',BUILD/'unsigned.apk')
with zipfile.ZipFile(BUILD/'unsigned.apk','a') as apk:apk.write(BUILD/'dex/classes.dex','classes.dex')
call([TOOLS/'zipalign','-f','4',BUILD/'unsigned.apk',BUILD/'aligned.apk'])
private=ROOT/'.secrets';private.mkdir(exist_ok=True,mode=0o700);passwordFile=private/'android-keystore-password';keystore=private/'android-pilot.keystore'
if not passwordFile.exists():passwordFile.write_text(secrets.token_hex(24)+'\n');passwordFile.chmod(0o600)
env['TA_ANDROID_KEYSTORE_PASSWORD']=passwordFile.read_text().strip()
if not keystore.exists():call([JAVA/'keytool','-genkeypair','-keystore',keystore,'-storepass:env','TA_ANDROID_KEYSTORE_PASSWORD','-keypass:env','TA_ANDROID_KEYSTORE_PASSWORD','-alias','testingagent','-keyalg','RSA','-keysize','2048','-validity','3650','-dname','CN=TestingAgent Pilot'])
keystore.chmod(0o600)
call([TOOLS/'apksigner','sign','--ks',keystore,'--ks-pass','env:TA_ANDROID_KEYSTORE_PASSWORD','--key-pass','env:TA_ANDROID_KEYSTORE_PASSWORD','--out',BUILD/'pilot.apk',BUILD/'aligned.apk'])
call([TOOLS/'apksigner','verify',BUILD/'pilot.apk'])
print(str(BUILD/'pilot.apk'))
