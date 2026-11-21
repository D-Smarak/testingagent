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
    {'role': 'user-a', 'username': 'ta_user_a', 'email': 'ta-user-a@testingagent.invalid', 'first_name': 'Testing', 'last_name': 'User A'},
    {'role': 'user-b', 'username': 'ta_user_b', 'email': 'ta-user-b@testingagent.invalid', 'first_name': 'Testing', 'last_name': 'User B'},
    {'role': 'admin', 'username': 'ta_admin', 'email': 'ta-admin@testingagent.invalid', 'first_name': 'Testing', 'last_name': 'Admin', 'admin': True},
    {'role': 'bruteforce', 'username': 'ta_bruteforce', 'email': 'ta-bruteforce@testingagent.invalid', 'first_name': 'Testing', 'last_name': 'Probe'},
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
    if hasattr(u, "first_name"): u.first_name = a.get("first_name", "Testing")
    if hasattr(u, "last_name"): u.last_name = a.get("last_name", "User")
    u.set_password(a["password"]); u.save()
    if a.get("admin"):
        u.groups.add(Group.objects.get_or_create(name="Admin")[0])
    created.append(a["username"])
print(json.dumps({"accounts": created}))
'''

# Synthetic fixture objects owned by User A, so IDOR probes have something private to target.
FIXTURES = r'''
from django.contrib.auth import get_user_model
from django.apps import apps
AddressBook = next(m for m in apps.get_models() if m.__name__ == "AddressBook")
a = get_user_model().objects.get(username="ta_user_a")
obj, created = AddressBook.objects.get_or_create(user=a, street_address="TestingAgent synthetic street 1", defaults=dict(
    address_type="shipping", location_type="home", city="Synthetic City", country="Nepal", phone_number="9800000000"))
print("fixture address", "created" if created else "exists")
'''

project = subprocess.run(['podman', 'inspect', CONTAINER, '--format', '{{index .Config.Labels "com.docker.compose.project"}}'], capture_output=True, text=True)
if project.returncode or project.stdout.strip() != 'nepolive-ta':
    sys.exit(f'{CONTAINER} is not part of the isolated nepolive-ta project; refusing to seed')

if '--fixtures-only' in sys.argv:
    f = subprocess.run(['podman', 'exec', CONTAINER, 'python', 'manage.py', 'shell', '-c', FIXTURES], capture_output=True, text=True, timeout=120)
    if f.returncode:
        sys.exit('fixture creation failed: ' + f.stderr[-500:])
    print(f.stdout.strip().splitlines()[-1])
    sys.exit(0)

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
f = subprocess.run(['podman', 'exec', CONTAINER, 'python', 'manage.py', 'shell', '-c', FIXTURES], capture_output=True, text=True, timeout=120)
print(f.stdout.strip().splitlines()[-1] if f.returncode == 0 else 'fixture creation failed: ' + f.stderr[-500:])
