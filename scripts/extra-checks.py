#!/usr/bin/env python3
import pathlib,subprocess,json,urllib.request,smtplib,email.message,time
R=pathlib.Path(__file__).resolve().parents[1];D=R/'.state/integration-evidence';K=R/'.secrets';B=R/'.tools/bin'
recipient=subprocess.check_output([B/'age-keygen','-y',K/'age-test.key'],text=True).strip();plain=D/'synthetic.yaml';encrypted=D/'age-probe.age';restored=D/'age-restored.yaml'
subprocess.run([B/'age','-r',recipient,'-o',encrypted,plain],check=True);subprocess.run([B/'age','-d','-i',K/'age-test.key','-o',restored,encrypted],check=True);assert plain.read_bytes()==restored.read_bytes();(D/'age-result.json').write_text(json.dumps({'encrypted':True,'decrypted':True,'bytes':plain.stat().st_size}))
message=email.message.EmailMessage();message['From']='probe@testingagent.invalid';message['To']='alpha@testingagent.invalid';message['Subject']='TestingAgent local mail capture';message.set_content('Synthetic local-only integration message')
with smtplib.SMTP('127.0.0.1',11025,timeout=5) as smtp:smtp.send_message(message)
time.sleep(1)
with urllib.request.urlopen('http://127.0.0.1:18025/api/v1/messages') as r:messages=json.load(r)
assert any(m['Subject']==message['Subject'] for m in messages['messages']);(D/'mailpit-result.json').write_text(json.dumps({'smtpCaptured':True,'apiRead':True,'externalDelivery':False}));print('Age and loopback-only Mailpit exercises passed')
