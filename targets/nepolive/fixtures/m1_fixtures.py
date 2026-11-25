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
import hashlib, json, pathlib, re, shutil, subprocess, sys, tempfile, time, urllib.request, ssl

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
# Upstream Event Live chat keeps its state in SQLite; the TA stack mounts it from this TestingAgent-owned directory.
CHAT_SQLITE = ROOT / '.state/targets/nepolive/chat-data/livechat_db'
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
    # M6 rich local fixtures: populate Wallet/Diamonds, Orders, StreamerProfile/Rupins, Collections & Notifications.
    'diamond_packages': [
        {'name': 'TA 100 Diamonds', 'diamonds': 100, 'price': '200.00', 'currency': 'NRP', 'category': 'normal'},
        {'name': 'TA 500 Diamonds', 'diamonds': 500, 'price': '950.00', 'currency': 'NRP', 'category': 'normal'},
    ],
    'wallets': {
        'ta_user_a': {'diamonds': 100, 'rupins': 0},
        'ta_user_b': {'diamonds': 250, 'rupins': 5000},
    },
    'streamer': {'user': 'ta_user_b', 'host_id': 'TA-HOST-B'},
    'orders': [
        {'sales_id': 'TA-M6-ORD-PENDING', 'user': 'ta_user_a', 'product': 'TA M1 VAT discounted 100->80', 'quantity': 1, 'status': 'pending'},
        {'sales_id': 'TA-M6-ORD-SHIPPED', 'user': 'ta_user_a', 'product': 'TA M1 VAT full price 1000', 'quantity': 1, 'status': 'shipped'},
        {'sales_id': 'TA-M6-ORD-DELIVERED', 'user': 'ta_user_a', 'product': 'TA M1 non-VAT discounted 500->450', 'quantity': 1, 'status': 'delivered'},
    ],
    'collections': [
        {'vendor': 'vat', 'name': 'TA VAT Featured Collection', 'description': 'Synthetic VAT-registered showcase', 'products': ['TA M1 VAT discounted 100->80', 'TA M1 VAT full price 1000'], 'featured': True, 'order': 1},
        {'vendor': 'novat', 'name': 'TA Value Picks Collection', 'description': 'Synthetic non-VAT showcase', 'products': ['TA M1 non-VAT discounted 500->450'], 'featured': False, 'order': 2},
    ],
    'notifications': [
        {'user': 'ta_user_a', 'title': 'TA M6: Order Confirmed', 'message': 'Your synthetic order TA-M6-ORD-PENDING is being prepared.', 'type': 'ecommerce', 'status': 'sent', 'route': '/my-orders'},
        {'user': 'ta_user_a', 'title': 'TA M6: Order Shipped', 'message': 'Your synthetic order TA-M6-ORD-SHIPPED is on the way.', 'type': 'ecommerce', 'status': 'delivered', 'route': '/my-orders'},
        {'user': 'ta_user_a', 'title': 'TA M6: Welcome Reward', 'message': 'Synthetic local fixture reward credited for testing.', 'type': 'reward', 'status': 'read', 'route': '/notifications'},
    ],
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
    # M6 rich local fixtures: diamond packages, wallets, streamer profile, multi-status orders, collections, notifications.
    DiamondPackage = M("UserManagement.DiamondPackage")
    diamond_pkgs = []
    for dp in cfg.get("diamond_packages", []):
        pkg, _ = DiamondPackage.objects.update_or_create(name=dp["name"], defaults=dict(
            diamonds=dp["diamonds"], price=Decimal(dp["price"]), currency=dp["currency"], category=dp["category"], is_active=True))
        diamond_pkgs.append({"id": pkg.id, "name": pkg.name, "diamonds": pkg.diamonds})
    Wallet = M("UserManagement.Wallet")
    wallets = {}
    for uname, wspec in cfg.get("wallets", {}).items():
        u = User.objects.get(username=uname)
        w, _ = Wallet.objects.update_or_create(user=u, defaults=dict(diamonds=wspec["diamonds"], rupins=wspec["rupins"]))
        wallets[uname] = {"diamonds": w.diamonds, "rupins": w.rupins}
    s_cfg = cfg.get("streamer")
    streamer_id = None
    if s_cfg:
        s_user = User.objects.get(username=s_cfg["user"])
        sp, _ = M("Agent.StreamerProfile").objects.update_or_create(user=s_user, defaults=dict(
            approved_by_admin=True, approved_at=timezone.now(), host_id=s_cfg["host_id"], is_active=True))
        streamer_id = sp.id
    Order, OrderItem = M("Ecommerce.Order"), M("Ecommerce.OrderItem")
    products_by_name = {p["name"]: Product.objects.get(name=p["name"]) for p in cfg["products"]}
    seeded_orders = []
    for o_cfg in cfg.get("orders", []):
        o_user = User.objects.get(username=o_cfg["user"])
        prod = products_by_name[o_cfg["product"]]
        unit = prod.discount_price if prod.discount_price is not None else prod.price
        qty = int(o_cfg["quantity"])
        sub = (unit * qty).quantize(Decimal("0.01"))
        vat = (sub * Decimal("0.13")).quantize(Decimal("0.01")) if prod.vendor.is_vat_registered else Decimal("0.00")
        delivery = Decimal("100.00")
        total = (sub + vat + delivery).quantize(Decimal("0.01"))
        order, _ = Order.objects.update_or_create(user=o_user, sales_id=o_cfg["sales_id"], defaults=dict(
            total_price=total, delivery_fee=delivery, shipping_address=address, billing_address=address,
            order_source="regular", subtotal=sub, vat_amount=vat, discount_amount=Decimal("0.00"), voucher_amount=Decimal("0.00")))
        item, _ = OrderItem.objects.update_or_create(order=order, product=prod, defaults=dict(
            quantity=qty, status=o_cfg["status"], price=unit, original_price=prod.price,
            vat_amount=vat, vat_percentage=Decimal("13.00") if prod.vendor.is_vat_registered else Decimal("0.00"),
            vendor_net=sub, vendor_amount=sub))
        seeded_orders.append({"orderId": order.id, "itemId": item.id, "salesId": o_cfg["sales_id"], "status": item.status})
    ProductCollection, ProductCollectionItem = M("Ecommerce.ProductCollection"), M("Ecommerce.ProductCollectionItem")
    seeded_collections = []
    for c_cfg in cfg.get("collections", []):
        v_obj, v_meta = vendors[c_cfg["vendor"]]
        col, _ = ProductCollection.objects.update_or_create(vendor=v_obj, name=c_cfg["name"], defaults=dict(
            description=c_cfg["description"], cover_photo=cfg["media"][v_meta["image"]],
            is_active=True, is_featured=c_cfg["featured"], featured_order=c_cfg["order"]))
        for pname in c_cfg["products"]:
            ProductCollectionItem.objects.get_or_create(collection=col, product=products_by_name[pname])
        seeded_collections.append({"id": col.id, "name": col.name, "items": len(c_cfg["products"])})
    Notification = M("notifications.Notification")
    seeded_notifs = []
    for n_cfg in cfg.get("notifications", []):
        n_user = User.objects.get(username=n_cfg["user"])
        notif, _ = Notification.objects.update_or_create(user=n_user, title=n_cfg["title"], defaults=dict(
            message=n_cfg["message"], type=n_cfg["type"], status=n_cfg["status"], route=n_cfg["route"]))
        seeded_notifs.append({"id": notif.id, "title": notif.title, "status": notif.status})
    out = {"category": category.id, "products": products, "addressId": address.id, "vip": vip, "reelId": reel.id,
           "vipLevels": sorted(VIPLevel.objects.values_list("level_number", flat=True)), "vipPlans": M("UserManagement.VIPPlans").objects.count(),
           "diamondPackages": diamond_pkgs, "wallets": wallets, "streamerId": streamer_id,
           "orders": seeded_orders, "collections": seeded_collections, "notifications": seeded_notifs}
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
if cfg.get("check_m6", True):
    for dp in cfg.get("diamond_packages", []):
        if not M("UserManagement.DiamondPackage").objects.filter(name=dp["name"], is_active=True).exists():
            problems.append("missing diamond package " + dp["name"])
    s_cfg = cfg.get("streamer")
    if s_cfg and not M("Agent.StreamerProfile").objects.filter(user__username=s_cfg["user"], is_active=True, approved_by_admin=True).exists():
        problems.append("missing active streamer profile for " + s_cfg["user"])
    for uname, wspec in cfg.get("wallets", {}).items():
        w = M("UserManagement.Wallet").objects.filter(user__username=uname).first()
        if not w or w.rupins < wspec["rupins"] or w.diamonds < wspec["diamonds"]:
            problems.append("wallet balance too low for " + uname)
    for o_cfg in cfg.get("orders", []):
        if not M("Ecommerce.OrderItem").objects.filter(order__sales_id=o_cfg["sales_id"], status=o_cfg["status"]).exists():
            problems.append("missing order " + o_cfg["sales_id"])
    for c_cfg in cfg.get("collections", []):
        if not M("Ecommerce.ProductCollection").objects.filter(name=c_cfg["name"], is_active=True).exists():
            problems.append("missing collection " + c_cfg["name"])
    for n_cfg in cfg.get("notifications", []):
        if not M("notifications.Notification").objects.filter(user__username=n_cfg["user"], title=n_cfg["title"]).exists():
            problems.append("missing notification " + n_cfg["title"])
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


def payload(digests, check_m6=True):
    return {**FIXTURE, 'check_m6': check_m6, 'media': {name: url(name) for name in digests}}


def verify(digests=None, check_m6=True):
    for c in (API, MINIO):
        require_isolated(c)
    digests = digests or {name: sha256(MEDIA / name) for name in MEDIA_SPECS}
    rows = django(DJANGO_VERIFY, payload(digests, check_m6=check_m6))
    media_problems, media = check_media(digests)
    problems = rows['problems'] + media_problems
    result = {'ok': not problems, 'problems': problems, 'm6Checked': check_m6, 'media': media, 'mediaSha256': digests}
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
        if CHAT_SQLITE.exists():
            import sqlite3  # online backup API: consistent while the chat service keeps writing
            with sqlite3.connect(CHAT_SQLITE) as src, sqlite3.connect(tmp / 'chat-livechat_db.sqlite') as dst:
                src.backup(dst)
        files = {p.name: {'sha256': sha256(p), 'bytes': p.stat().st_size} for p in sorted(tmp.iterdir())}
        manifest = {'name': name, 'createdAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), 'project': PROJECT,
                    'databases': DATABASES, 'owners': owners, 'buckets': BUCKETS, 'files': files, 'chatSqlite': CHAT_SQLITE.exists(),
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
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]{0,63}', name):
        sys.exit(f'invalid snapshot name {name!r}')
    source = (STORE / 'snapshots' / name).resolve()
    if source.parent != (STORE / 'snapshots').resolve() or not source.is_dir():
        sys.exit(f'snapshot {name!r} not found')
    manifest = json.loads((source / 'manifest.json').read_text())
    if manifest.get('project') != PROJECT:
        sys.exit('snapshot is not from the isolated stack')
    for file, meta in manifest['files'].items():
        if pathlib.Path(file).name != file or '/' in file or '\\' in file:
            sys.exit(f'invalid snapshot file entry {file!r}')
        if sha256(source / file) != meta['sha256']:
            sys.exit(f'snapshot file {file} failed its sha256 check; refusing to restore')
    for db in manifest['databases']:
        if db not in DATABASES or not re.fullmatch(r'[A-Za-z0-9_]+', str(manifest['owners'].get(db, ''))):
            sys.exit(f'unexpected database or owner in manifest: {db!r}')
    for bucket in manifest['buckets']:
        if bucket not in BUCKETS:
            sys.exit(f'unexpected bucket in manifest: {bucket!r}')
    for c in (API, PG, MINIO, REDIS, 'nepolive_ta_nginx'):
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
            mc(f'mc mirror --quiet --overwrite --remove /tmp/ta-snap ta/{bucket} >/dev/null && rm -rf /tmp/ta-snap')
        if manifest.get('chatSqlite'):
            # The chat services are paused, so the file can be replaced whole (stale WAL/SHM files removed first).
            for suffix in ('-wal', '-shm'):
                pathlib.Path(str(CHAT_SQLITE) + suffix).unlink(missing_ok=True)
            shutil.copyfile(source / 'chat-livechat_db.sqlite', CHAT_SQLITE)
        # Cached sessions, throttles and Celery state would otherwise describe the pre-restore database.
        r = sh([ENGINE, 'exec', REDIS, 'redis-cli', 'FLUSHALL'])
        if r.returncode or 'OK' not in r.stdout:
            sys.exit('flushing the isolated Redis failed')
    finally:
        if paused:
            sh([ENGINE, 'start', *paused], check=True)
    wait_api()
    # Restarted app containers receive new IPs on nepolive_net; reload nginx and wait until new workers serve 200.
    sh([ENGINE, 'exec', 'nepolive_ta_nginx', 'nginx', '-s', 'reload'], check=True)
    ctx = ssl._create_unverified_context()
    deadline = time.time() + 45
    while True:
        try:
            with urllib.request.urlopen(urllib.request.Request(f'{ORIGIN}/api/schema/'), context=ctx, timeout=10) as resp:
                if resp.status == 200:
                    break
        except Exception:
            pass
        if time.time() > deadline:
            sys.exit('nginx upstream did not recover HTTP 200 on /api/schema/ after reload')
        time.sleep(1.5)
    applied = django(PASSWORD_APPLY, hashes)
    current_fixture_sha = hashlib.sha256(json.dumps(FIXTURE, sort_keys=True).encode()).hexdigest()
    snap_fixture_sha = manifest.get('fixtureSha256')
    # Pre-M6 snapshots (e.g. m1-seed, post-pull-seed-2026-11-23) do not contain M6 rows; verify M1 invariants cleanly.
    check_m6 = (snap_fixture_sha == current_fixture_sha)
    result = verify(check_m6=check_m6)
    print(json.dumps({'restored': name, 'seconds': round(time.time() - started, 1), 'pausedContainers': len(paused), 'accountsRehashed': applied['accounts'], 'm6Checked': check_m6, 'ok': result['ok']}))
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
