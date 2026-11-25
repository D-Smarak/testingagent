#!/usr/bin/env python3
"""Repeatable synthetic fixtures for the ISOLATED local NepoLive stack (`nepolive-ta` only).

  m1_fixtures.py seed               idempotent seed (no password rotation) + verify
  m1_fixtures.py verify             check fixture rows and that the reel media is playable over local HTTPS
  m1_fixtures.py snapshot NAME      pg_dump of every app database + MinIO bucket archive + sha256 manifest
  m1_fixtures.py restore NAME       restore a snapshot (app containers paused), then verify
  m1_fixtures.py list

Safety: every container must carry the compose project label `nepolive-ta`; the owner's `nepolive-infra_*` stack,
volumes and other host resources are never touched. Synthetic accounts use the reserved `.invalid` TLD. Passwords
are never generated, printed or stored here: accounts come from scripts/phase-a/seed-local-accounts.py (OpenBao),
and a restore re-applies the *current* password hashes so OpenBao credentials keep working after any restore.
Product rows record only inputs (price, discount, stock, vendor VAT registration); expected totals are computed by
independent oracles, never copied from NepoLive code.
"""
import hashlib, json, pathlib, shutil, subprocess, sys, tempfile, time, urllib.request, ssl

ROOT = pathlib.Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / 'scripts'))
from platform_utils import container_engine

ENGINE = container_engine()
STORE = ROOT / '.state/fixtures/nepolive'
MEDIA = STORE / 'media'
PROJECT = 'nepolive-ta'
API, PG, MINIO, REDIS = 'nepolive_ta_api', 'nepolive_ta_postgres', 'nepolive_ta_minio', 'nepolive_ta_redis'
DATABASES = ['nepolive_db', 'private_message', 'livechat_db']
BUCKETS = ['nepolive-media', 'nepolive-music']
ORIGIN = 'https://localhost:8443'
PREFIX = 'ta-fixtures/m1'
# Datastores and fronts stay up during a restore; every other service of the project is paused (it holds DB connections).
KEEP_RUNNING = {'postgres', 'redis', 'minio', 'rabbitmq', 'mailpit', 'nginx', 'nepolive_admin'}

MEDIA_SPECS = {
    # name: ffmpeg arguments (deterministic synthetic sources; no real people, music or brands)
    'reel-1.mp4': ['-f', 'lavfi', '-i', 'testsrc2=size=360x640:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
                   '-t', '5', '-c:v', 'ta-h264', '-pix_fmt', 'yuv420p', '-b:v', '600k', '-c:a', 'aac', '-b:a', '64k',
                   '-movflags', '+faststart', '-map_metadata', '-1', '-fflags', '+bitexact'],
    'reel-1-thumb.png': ['-f', 'lavfi', '-i', 'testsrc2=size=360x640', '-frames:v', '1', '-fflags', '+bitexact'],
    'product-vat.png': ['-f', 'lavfi', '-i', 'color=c=0x2e7d32:s=512x512', '-frames:v', '1', '-fflags', '+bitexact'],
    'product-novat.png': ['-f', 'lavfi', '-i', 'color=c=0xef6c00:s=512x512', '-frames:v', '1', '-fflags', '+bitexact'],
}
url = lambda name: f'{ORIGIN}/media/nepolive-media/{PREFIX}/{name}'

FIXTURE = {
    'category': 'TestingAgent M1 Fixtures',
    'vendors': [
        {'key': 'vat', 'username': 'ta_vendor_vat', 'email': 'ta-vendor-vat@testingagent.invalid', 'store': 'TA VAT Registered Store',
         'vat': True, 'vat_number': '600000001', 'pan': '600000001', 'image': 'product-vat.png'},
        {'key': 'novat', 'username': 'ta_vendor_novat', 'email': 'ta-vendor-novat@testingagent.invalid', 'store': 'TA Unregistered Store',
         'vat': False, 'vat_number': None, 'pan': '600000002', 'image': 'product-novat.png'},
    ],
    # Inputs only. Nepal VAT Act 2052 s.12(3) oracle: VAT is 13% of the discounted price, and 0 for unregistered vendors.
    'products': [
        {'name': 'TA M1 VAT discounted 100->80', 'vendor': 'vat', 'price': '100.00', 'discount_price': '80.00', 'stock': 5, 'weight_kg': '0.50'},
        {'name': 'TA M1 VAT full price 1000', 'vendor': 'vat', 'price': '1000.00', 'discount_price': None, 'stock': 3, 'weight_kg': '1.00'},
        {'name': 'TA M1 non-VAT discounted 500->450', 'vendor': 'novat', 'price': '500.00', 'discount_price': '450.00', 'stock': 2, 'weight_kg': '0.50'},
        {'name': 'TA M1 non-VAT out of stock 250', 'vendor': 'novat', 'price': '250.00', 'discount_price': None, 'stock': 0, 'weight_kg': '0.25'},
    ],
    'address': {'user': 'ta_user_a', 'street_address': 'TestingAgent M1 street 1', 'city': 'Kathmandu', 'postal_code': '44600',
                'country': 'Nepal', 'phone_number': '9800000001'},
    'vip': {'ta_user_b': 2},  # User B holds an active VIP 2 membership; User A holds none (purchase/upgrade paths).
    'reel': {'user': 'ta_user_b', 'video': 'reel-1.mp4', 'thumb': 'reel-1-thumb.png', 'description': 'TestingAgent synthetic reel (M1 fixture)', 'duration': 5},
}

DJANGO_SEED = r'''
import json, sys
from datetime import timedelta
from decimal import Decimal
from django.apps import apps
from django.contrib.auth import get_user_model
from django.core.management import call_command
from django.db import transaction
from django.utils import timezone
M = lambda label: apps.get_model(label)
cfg = json.load(sys.stdin)
User = get_user_model()
for name in ("ta_user_a", "ta_user_b"):
    u = User.objects.filter(username=name).first()
    if not u or not u.email.endswith("@testingagent.invalid"):
        raise SystemExit("missing synthetic account %s: run scripts/phase-a/seed-local-accounts.py first" % name)
if not M("UserManagement.VIPLevel").objects.exists():
    call_command("seed_vip_levels")  # NepoLive's own tier source of truth
out = {}
with transaction.atomic():
    Category = M("Ecommerce.Category")
    category, _ = Category.objects.get_or_create(name=cfg["category"], parent=None)
    vendors = {}
    for v in cfg["vendors"]:
        user = User.objects.filter(username=v["username"]).first() or User(username=v["username"])
        if not v["email"].endswith("@testingagent.invalid"): raise SystemExit("refusing non-synthetic vendor")
        user.email = v["email"]; user.is_active = True
        if user.pk is None: user.set_unusable_password()
        user.save()
        vendor, _ = M("Ecommerce.Vendor").objects.update_or_create(user=user, defaults=dict(
            business_type="btoc", category=category, company_name=v["store"], company_email=v["email"], company_phone_number="9800000099",
            business_registration_number="TA-" + v["key"].upper(), city="Kathmandu", street="TestingAgent synthetic road", bank_name="bank1",
            account_name=v["store"], account_number="000000000000", branch_name="Synthetic", bank_code="TA0000", store_name=v["store"],
            application_status="approved", is_approved=True, is_rejected=False, is_banned=False,
            is_vat_registered=v["vat"], vat_number=v["vat_number"], pan_number=v["pan"], legal_business_name=v["store"]))
        M("Ecommerce.VendorDeliverySettings").objects.update_or_create(vendor=vendor, defaults=dict(base_fee=Decimal("100.00"), per_kg_fee=Decimal("0"), is_active=True))
        vendors[v["key"]] = (vendor, v)
    products = []
    Product = M("Ecommerce.Product")
    for p in cfg["products"]:
        vendor, v = vendors[p["vendor"]]
        product, _ = Product.objects.update_or_create(vendor=vendor, name=p["name"], defaults=dict(
            category=category, description="Synthetic TestingAgent fixture product", price=Decimal(p["price"]),
            discount_price=Decimal(p["discount_price"]) if p["discount_price"] else None, discount_percentage=None,
            vat_percentage=Decimal("13.00") if v["vat"] else Decimal("0"), stock=p["stock"], weight_kg=Decimal(p["weight_kg"]),
            product_status="active", is_draft=False, is_banned=False))
        M("Ecommerce.ProductImage").objects.get_or_create(product=product, image=cfg["media"][v["image"]])
        products.append({"id": product.id, "name": p["name"], "vendorVatRegistered": v["vat"], "price": str(product.price),
                         "discountPrice": str(product.discount_price) if product.discount_price is not None else None, "stock": product.stock})
    a = cfg["address"]
    buyer = User.objects.get(username=a["user"])
    AddressBook = M("Ecommerce.AddressBook")
    address, _ = AddressBook.objects.update_or_create(user=buyer, street_address=a["street_address"], defaults=dict(
        address_type="shipping", location_type="home", city=a["city"], postal_code=a["postal_code"], country=a["country"],
        phone_number=a["phone_number"], is_default_shipping=True))
    AddressBook.objects.filter(user=buyer, is_default_shipping=True).exclude(pk=address.pk).update(is_default_shipping=False)
    UserVIP, VIPLevel = M("UserManagement.UserVIP"), M("UserManagement.VIPLevel")
    vip = {}
    for name, level_number in cfg["vip"].items():
        level = VIPLevel.objects.get(level_number=level_number)
        member = User.objects.get(username=name)
        UserVIP.objects.update_or_create(user=member, defaults=dict(vip_level=level, start_date=timezone.now(), end_date=timezone.now() + timedelta(days=30), is_active=True))
        vip[name] = level_number
    UserVIP.objects.filter(user__username="ta_user_a").delete()
    r = cfg["reel"]
    Reel = M("ScrollReels.Reel")
    reel, _ = Reel.objects.update_or_create(user=User.objects.get(username=r["user"]), description=r["description"], defaults=dict(
        media_type="video", video_url=cfg["media"][r["video"]], thumbnail_url=cfg["media"][r["thumb"]], duration=r["duration"],
        processing_status="ready", is_draft=False, published_at=timezone.now(), view_privacy="everyone", allow_comments=True,
        is_banned_reel=False))
    out = {"category": category.id, "products": products, "addressId": address.id, "vip": vip, "reelId": reel.id,
           "vipLevels": sorted(VIPLevel.objects.values_list("level_number", flat=True)), "vipPlans": M("UserManagement.VIPPlans").objects.count()}
print("TA_FIXTURE " + json.dumps(out, default=str))
'''

DJANGO_VERIFY = r'''
import json, sys
from django.apps import apps
from django.contrib.auth import get_user_model
M = lambda label: apps.get_model(label)
cfg = json.load(sys.stdin)
User = get_user_model()
problems = []
for p in cfg["products"]:
    row = M("Ecommerce.Product").objects.filter(name=p["name"]).select_related("vendor").first()
    if not row: problems.append("missing product " + p["name"]); continue
    want_vat = next(v["vat"] for v in cfg["vendors"] if v["key"] == p["vendor"])
    got = (str(row.price), str(row.discount_price) if row.discount_price is not None else None, row.stock, row.vendor.is_vat_registered, row.product_status, row.is_draft)
    want = (p["price"], p["discount_price"], p["stock"], want_vat, "active", False)
    if got != want: problems.append("product %s is %s, expected %s" % (p["name"], got, want))
a = cfg["address"]
if not M("Ecommerce.AddressBook").objects.filter(user__username=a["user"], street_address=a["street_address"], is_default_shipping=True).exists():
    problems.append("buyer default address missing")
for name, level in cfg["vip"].items():
    if not M("UserManagement.UserVIP").objects.filter(user__username=name, vip_level__level_number=level, is_active=True).exists():
        problems.append("VIP %s for %s missing" % (level, name))
if M("UserManagement.UserVIP").objects.filter(user__username="ta_user_a", is_active=True).exists(): problems.append("user A unexpectedly VIP")
if not M("UserManagement.VIPLevel").objects.exists(): problems.append("no VIP levels")
reel = M("ScrollReels.Reel").objects.filter(description=cfg["reel"]["description"]).first()
if not reel or reel.video_url != cfg["media"][cfg["reel"]["video"]] or reel.processing_status != "ready": problems.append("reel missing or not ready")
print("TA_VERIFY " + json.dumps({"problems": problems}))
'''


def sh(args, **kw):
    kw.setdefault('capture_output', True)
    kw.setdefault('text', True)
    kw.setdefault('timeout', 600)
    return subprocess.run(args, **kw)


def require_isolated(container):
    r = sh([ENGINE, 'inspect', container, '--format', '{{index .Config.Labels "com.docker.compose.project"}}'])
    if r.returncode or r.stdout.strip() != PROJECT:
        sys.exit(f'{container} is not part of the isolated {PROJECT} project; refusing')


def sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def django(script, payload):
    r = sh([ENGINE, 'exec', '-i', API, 'python', 'manage.py', 'shell', '-c', script], input=json.dumps(payload))
    tag = next((line for line in r.stdout.splitlines() if line.startswith('TA_')), None)
    if r.returncode or not tag:
        sys.exit('Django step failed: ' + (r.stderr or r.stdout)[-800:].replace('\n', ' '))
    return json.loads(tag.split(' ', 1)[1])


def mc(command):
    """Run `mc` inside the MinIO container with its own root credentials (never read on the host)."""
    r = sh([ENGINE, 'exec', MINIO, 'sh', '-c', 'mc alias set ta http://127.0.0.1:9000 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null && ' + command])
    if r.returncode:
        sys.exit('MinIO step failed: ' + str(r.stderr)[-400:])
    return r


def h264_encoder():
    result = sh(['ffmpeg', '-hide_banner', '-encoders'], check=True)
    names = {line.split()[1] for line in result.stdout.splitlines() if line.startswith(' V') and len(line.split()) > 1}
    for name in ('libx264', 'libopenh264', 'h264_videotoolbox'):
        if name in names:
            return name
    raise RuntimeError('ffmpeg needs libx264, libopenh264 or h264_videotoolbox')


def ensure_media():
    MEDIA.mkdir(parents=True, exist_ok=True)
    digests = {}
    for name, args in MEDIA_SPECS.items():
        target = MEDIA / name
        if not target.exists():
            encoder = h264_encoder() if 'ta-h264' in args else None
            options = [encoder if arg == 'ta-h264' else arg for arg in args]
            r = sh(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', *options, str(target)])
            if r.returncode:
                sys.exit(f'ffmpeg could not create {name}: {r.stderr[-300:]}')
        digests[name] = sha256(target)
        require_isolated(MINIO)
        sh([ENGINE, 'cp', str(target), f'{MINIO}:/tmp/ta-{name}'], check=True)
        mc(f'mc cp --quiet /tmp/ta-{name} ta/nepolive-media/{PREFIX}/{name} >/dev/null && rm -f /tmp/ta-{name}')
    return digests


def check_media(digests):
    """The reel must be byte-identical over local HTTPS and seekable (HTTP 206), like a phone player requests it."""
    ctx = ssl.create_default_context()
    ctx.check_hostname, ctx.verify_mode = False, ssl.CERT_NONE  # local self-signed stack; identity is checked by sha256 below
    problems = []
    for name, digest in digests.items():
        with urllib.request.urlopen(url(name), context=ctx, timeout=20) as r:
            body = r.read()
        if hashlib.sha256(body).hexdigest() != digest:
            problems.append(f'{name} served bytes differ from the fixture')
    req = urllib.request.Request(url('reel-1.mp4'), headers={'Range': 'bytes=0-1023'})
    with urllib.request.urlopen(req, context=ctx, timeout=20) as r:
        if r.status != 206 or not r.headers.get('Content-Type', '').startswith('video/mp4'):
            problems.append(f'reel range request returned {r.status} {r.headers.get("Content-Type")}')
    probe = sh(['ffprobe', '-v', 'error', '-tls_verify', '0', '-show_entries', 'stream=codec_name,width,height:format=duration', '-of', 'json', '-i', url('reel-1.mp4')])
    info = json.loads(probe.stdout or '{}')
    codecs = sorted(s.get('codec_name') for s in info.get('streams', []))
    duration = float(info.get('format', {}).get('duration', 0))
    if codecs != ['aac', 'h264'] or not 4.5 <= duration <= 5.5:
        problems.append(f'reel is not a 5 s h264/aac stream ({codecs}, {duration})')
    return problems, {'codecs': codecs, 'duration': duration}


def payload(digests):
    return {**FIXTURE, 'media': {name: url(name) for name in digests}}


def verify(digests=None):
    for c in (API, MINIO):
        require_isolated(c)
    digests = digests or {name: sha256(MEDIA / name) for name in MEDIA_SPECS}
    rows = django(DJANGO_VERIFY, payload(digests))
    media_problems, media = check_media(digests)
    problems = rows['problems'] + media_problems
    result = {'ok': not problems, 'problems': problems, 'media': media, 'mediaSha256': digests}
    print(json.dumps(result, indent=2))
    return result


def app_containers():
    r = sh([ENGINE, 'ps', '--filter', f'label=com.docker.compose.project={PROJECT}', '--format', '{{.Names}}\t{{index .Labels "com.docker.compose.service"}}'])
    pairs = [line.split('\t') for line in r.stdout.splitlines() if '\t' in line]
    return [name for name, service in pairs if service not in KEEP_RUNNING]


def pg(command, **kw):
    require_isolated(PG)
    return sh([ENGINE, 'exec', '-i', PG, 'sh', '-c', command], **kw)


def snapshot(name):
    if not name.replace('-', '').replace('_', '').isalnum() or len(name) > 60:
        sys.exit('snapshot names are letters, digits, - and _')
    target = STORE / 'snapshots' / name
    if target.exists():
        sys.exit(f'snapshot {name} already exists')
    STORE.mkdir(parents=True, exist_ok=True)
    tmp = pathlib.Path(tempfile.mkdtemp(dir=STORE))
    try:
        owners = {}
        for db in DATABASES:
            owner = pg(f'psql -U "$POSTGRES_USER" -d postgres -Atc "select pg_catalog.pg_get_userbyid(datdba) from pg_database where datname=\'{db}\'"')
            owners[db] = owner.stdout.strip()
            with open(tmp / f'{db}.dump', 'wb') as f:
                r = subprocess.run([ENGINE, 'exec', PG, 'sh', '-c', f'pg_dump -U "$POSTGRES_USER" -Fc {db}'], stdout=f, stderr=subprocess.PIPE, timeout=900)
            if r.returncode or not owners[db]:
                sys.exit(f'pg_dump {db} failed: {r.stderr[-300:]!r}')
        for bucket in BUCKETS:
            mc(f'rm -rf /tmp/ta-snap && mkdir -p /tmp/ta-snap && mc mirror --quiet ta/{bucket} /tmp/ta-snap >/dev/null')
            with open(tmp / f'{bucket}.tar', 'wb') as f:
                r = subprocess.run([ENGINE, 'exec', MINIO, 'tar', '-C', '/tmp/ta-snap', '-cf', '-', '.'], stdout=f, stderr=subprocess.PIPE, timeout=900)
            if r.returncode:
                sys.exit(f'archiving bucket {bucket} failed')
            mc('rm -rf /tmp/ta-snap')
        files = {p.name: {'sha256': sha256(p), 'bytes': p.stat().st_size} for p in sorted(tmp.iterdir())}
        manifest = {'name': name, 'createdAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), 'project': PROJECT,
                    'databases': DATABASES, 'owners': owners, 'buckets': BUCKETS, 'files': files,
                    'fixtureSha256': hashlib.sha256(json.dumps(FIXTURE, sort_keys=True).encode()).hexdigest()}
        (tmp / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp.rename(target)
        print(json.dumps({'snapshot': str(target.relative_to(ROOT)), 'files': files}, indent=2))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


PASSWORD_DUMP = r'''
import json
from django.contrib.auth import get_user_model
rows = {u.username: u.password for u in get_user_model().objects.filter(username__startswith="ta_", email__endswith="@testingagent.invalid")}
print("TA_HASHES " + json.dumps(rows))
'''
PASSWORD_APPLY = r'''
import json, sys
from django.contrib.auth import get_user_model
User = get_user_model()
rows = json.load(sys.stdin)
n = 0
for name, hashed in rows.items():
    n += User.objects.filter(username=name, email__endswith="@testingagent.invalid").update(password=hashed)
print("TA_APPLIED " + json.dumps({"accounts": n}))
'''


def wait_api(seconds=240):
    deadline = time.time() + seconds
    while time.time() < deadline:
        r = sh([ENGINE, 'exec', API, 'python', 'manage.py', 'shell', '-c', 'print("TA_UP")'], timeout=120)
        if 'TA_UP' in r.stdout:
            return
        time.sleep(5)
    sys.exit('API did not come back after restore')


def restore(name):
    source = STORE / 'snapshots' / name
    manifest = json.loads((source / 'manifest.json').read_text())
    if manifest.get('project') != PROJECT:
        sys.exit('snapshot is not from the isolated stack')
    for file, meta in manifest['files'].items():
        if sha256(source / file) != meta['sha256']:
            sys.exit(f'snapshot file {file} failed its sha256 check; refusing to restore')
    for c in (API, PG, MINIO, REDIS):
        require_isolated(c)
    started = time.time()
    # Current synthetic-account hashes (held in memory only) keep OpenBao credentials valid after the restore.
    hashes = django(PASSWORD_DUMP, {})
    paused = app_containers()
    for container in paused:
        require_isolated(container)
    if paused:
        sh([ENGINE, 'stop', '-t', '20', *paused], check=True)
    try:
        for db in manifest['databases']:
            owner = manifest['owners'][db]
            r = pg(f'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres -c \'DROP DATABASE IF EXISTS "{db}" WITH (FORCE)\' -c \'CREATE DATABASE "{db}" OWNER "{owner}"\'')
            if r.returncode:
                sys.exit(f'recreating {db} failed: {r.stderr[-300:]}')
            with open(source / f'{db}.dump', 'rb') as f:
                r = subprocess.run([ENGINE, 'exec', '-i', PG, 'sh', '-c', f'pg_restore -U "$POSTGRES_USER" --exit-on-error -d {db}'], stdin=f, capture_output=True, timeout=900)
            if r.returncode:
                sys.exit(f'pg_restore {db} failed: {r.stderr[-400:]!r}')
        for bucket in manifest['buckets']:
            with open(source / f'{bucket}.tar', 'rb') as f:
                r = subprocess.run([ENGINE, 'exec', '-i', MINIO, 'sh', '-c', 'rm -rf /tmp/ta-snap && mkdir -p /tmp/ta-snap && tar -C /tmp/ta-snap -xf -'], stdin=f, capture_output=True, timeout=900)
            if r.returncode:
                sys.exit(f'unpacking bucket {bucket} failed')
            mc(f'mc mirror --quiet --overwrite --remove /tmp/ta-snap ta/{bucket} >/dev/null; rm -rf /tmp/ta-snap')
        # Cached sessions, throttles and Celery state would otherwise describe the pre-restore database.
        r = sh([ENGINE, 'exec', REDIS, 'redis-cli', 'FLUSHALL'])
        if r.returncode or 'OK' not in r.stdout:
            sys.exit('flushing the isolated Redis failed')
    finally:
        if paused:
            sh([ENGINE, 'start', *paused])
    wait_api()
    applied = django(PASSWORD_APPLY, hashes)
    result = verify()
    print(json.dumps({'restored': name, 'seconds': round(time.time() - started, 1), 'pausedContainers': len(paused), 'accountsRehashed': applied['accounts'], 'ok': result['ok']}))
    if not result['ok']:
        sys.exit(1)


def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else ''
    if cmd == 'seed':
        for c in (API, MINIO):
            require_isolated(c)
        digests = ensure_media()
        summary = django(DJANGO_SEED, payload(digests))
        print(json.dumps({'seeded': summary}, indent=2))
        sys.exit(0 if verify(digests)['ok'] else 1)
    elif cmd == 'verify':
        sys.exit(0 if verify()['ok'] else 1)
    elif cmd == 'snapshot' and len(sys.argv) == 3:
        snapshot(sys.argv[2])
    elif cmd == 'restore' and len(sys.argv) == 3:
        restore(sys.argv[2])
    elif cmd == 'list':
        for m in sorted((STORE / 'snapshots').glob('*/manifest.json')):
            meta = json.loads(m.read_text())
            print(meta['name'], meta['createdAt'], sum(f['bytes'] for f in meta['files'].values()), 'bytes')
    else:
        sys.exit(__doc__)


if __name__ == '__main__':
    main()
