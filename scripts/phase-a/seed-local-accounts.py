#!/usr/bin/env python3
"""Create synthetic NepoLive accounts in the ISOLATED local stack (nepolive_ta_* containers) and store their
credentials in OpenBao via `testingagent secret put --stdin`.

- Local only: refuses any container that is not part of the TestingAgent-owned `nepolive-ta` project.
- Emails use the reserved `.invalid` TLD, so no message can ever be delivered.
- Passwords are random, travel only over stdin (never argv, logs or stdout) and are never printed.
- Idempotent: re-running rotates the passwords of the same synthetic accounts.
"""
import json, pathlib, secrets, subprocess, sys

ROOT = pathlib.Path(__file__).resolve().parents[2]
CONTAINER = 'nepolive_ta_api'
BAO_PREFIX = 'testingagent/targets/nepolive/local/accounts/'
ACCOUNTS = [
    {'role': 'user-a', 'username': 'ta_user_a', 'email': 'ta-user-a@testingagent.invalid'},
    {'role': 'user-b', 'username': 'ta_user_b', 'email': 'ta-user-b@testingagent.invalid'},
    {'role': 'admin', 'username': 'ta_admin', 'email': 'ta-admin@testingagent.invalid', 'admin': True},
    {'role': 'bruteforce', 'username': 'ta_bruteforce', 'email': 'ta-bruteforce@testingagent.invalid'},
]
DJANGO = r'''
import json, sys
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group
User = get_user_model()
created = []
for a in json.load(sys.stdin):
    if not a["email"].endswith("@testingagent.invalid"):
        raise SystemExit("refusing non-synthetic account")
    u = User.objects.filter(username=a["username"]).first() or User(username=a["username"])
    u.email = a["email"]; u.is_email_verified = True; u.is_active = True
    u.set_password(a["password"]); u.save()
    if a.get("admin"):
        u.groups.add(Group.objects.get_or_create(name="Admin")[0])
    created.append(a["username"])
print(json.dumps({"accounts": created}))
'''

project = subprocess.run(['podman', 'inspect', CONTAINER, '--format', '{{index .Config.Labels "com.docker.compose.project"}}'], capture_output=True, text=True)
if project.returncode or project.stdout.strip() != 'nepolive-ta':
    sys.exit(f'{CONTAINER} is not part of the isolated nepolive-ta project; refusing to seed')

for a in ACCOUNTS:
    a['password'] = secrets.token_urlsafe(24)
r = subprocess.run(['podman', 'exec', '-i', CONTAINER, 'python', 'manage.py', 'shell', '-c', DJANGO], input=json.dumps(ACCOUNTS), capture_output=True, text=True, timeout=180)
if r.returncode:
    sys.exit('account creation failed: ' + r.stderr[-800:].replace('\n', ' '))
print(r.stdout.strip().splitlines()[-1])
for a in ACCOUNTS:
    w = subprocess.run([str(ROOT / 'bin/testingagent'), 'secret', 'put', BAO_PREFIX + a['role'], '--stdin'], input=json.dumps({'email': a['email'], 'password': a['password']}), capture_output=True, text=True, timeout=60)
    if w.returncode:
        sys.exit(f'storing {a["role"]} in OpenBao failed: {w.stderr[-300:]}')
    print(f'stored {BAO_PREFIX}{a["role"]} (value not shown)')
