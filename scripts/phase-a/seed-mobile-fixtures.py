#!/usr/bin/env python3
"""Populate the ISOLATED local NepoLive stack (nepolive_ta_* containers) with disposable synthetic content so that
mobile exploration reaches real, non-empty screens (Reels feed, Shop/products, vendors, onboarding geo pickers).

Why: a fresh `nepolive-ta` database has no reference data (Nepal provinces, interests, levels, categories) and no
content (Reel=0, Product=0). Onboarding then dead-ends on "No province options are available yet" and every feed is
an empty state, so exploration only ever proves empty screens.

Safety contract:
- Refuses any container that is not part of the TestingAgent-owned compose project `nepolive-ta`, and refuses unless
  the Django database host is the compose-internal `postgres` service of that project.
- Runs NepoLive's OWN reference and dev seeders (read-only inputs, never modified) with small counts and WITHOUT
  `--force`, so nothing pre-existing is deleted. Seeders are idempotent or additive.
- Media stays local: synthetic, label-free PNGs are generated in memory and stored content-addressed in the isolated
  MinIO bucket `nepolive-media` (created exactly like nepolive-infra scripts/bootstrap.sh step 7; the MinIO root
  credentials are expanded inside the container and never reach this script). Every seeded media URL that points to a non-local host (stock-photo
  CDNs, NepoLive's CloudFront) is rewritten to those local images, and seeded video reels become photo reels, so a
  local build never needs to leave the loopback origin.
- Seeder console output is captured inside the container and never printed; only counts and redacted warnings
  leave the container. No credential is read, printed or stored by this script.

Usage: scripts/phase-a/seed-mobile-fixtures.py [--scale small|medium] [--media-base https://localhost:8443/media/nepolive-media] [--report PATH] [--dry-run]
"""
import hashlib, json, pathlib, random, struct, subprocess, sys, zlib

CONTAINER = 'nepolive_ta_api'
MINIO = 'nepolive_ta_minio'
PROJECT = 'nepolive-ta'

DJANGO = r'''
import io, json, re, sys, zlib, struct, hashlib, random
from urllib.parse import urlparse
from django.apps import apps
from django.conf import settings
from django.core.management import call_command
from django.db import models, transaction

args = json.load(sys.stdin)
if settings.DATABASES["default"].get("HOST") != "postgres":
    raise SystemExit("refusing: database host is not the isolated compose postgres service")

MEDIA_FIELD = re.compile(r"(url|image|img|avatar|thumbnail|picture|photo|logo|banner|cover|icon|media|poster|gallery)", re.I)
COUNT_MODELS = ["ScrollReels.Reel", "ScrollReels.ReelImage", "Ecommerce.Product", "Ecommerce.Vendor", "Ecommerce.Category",
                "UserManagement.User", "LiveEntertainment.SoloStream", "Ecommerce.NepalProvince", "Ecommerce.NepalDistrict", "Ecommerce.NepalMunicipality"]

def counts():
    out = {}
    for m in apps.get_models():
        label = f"{m._meta.app_label}.{m.__name__}"
        if label in COUNT_MODELS:
            try: out[label] = m.objects.count()
            except Exception as e: out[label] = "error:" + type(e).__name__
    return out

secret_values = []
try:
    from Nepolive.management.commands._seed_dev_constants import DEV_PASSWORD
    secret_values.append(str(DEV_PASSWORD))
except Exception:
    pass

def redact(text):
    for s in secret_values:
        if s: text = text.replace(s, "[redacted]")
    text = re.sub(r"(?i)(password|passwd|secret|token)\S*\s*[:=/]\s*\S+", r"\1=[redacted]", text)
    return text

def run(cmd, **kw):
    buf, err = io.StringIO(), io.StringIO()
    try:
        call_command(cmd, stdout=buf, stderr=err, **kw)
        warn = [l for l in (buf.getvalue() + err.getvalue()).splitlines() if re.search(r"warn|error|skip", l, re.I)]
        return {"cmd": cmd, "ok": True, "warnings": [redact(l)[:200] for l in warn[:5]]}
    except SystemExit as e:
        return {"cmd": cmd, "ok": False, "error": redact(f"SystemExit {e}")[:200]}
    except Exception as e:
        return {"cmd": cmd, "ok": False, "error": redact(f"{type(e).__name__}: {e}")[:300]}

before = counts()
if args.get("dryRun"):
    print("TA_FIXTURES " + json.dumps({"dryRun": True, "before": before}))
    raise SystemExit(0)

# ---- 1. Reference data required by onboarding and the shop (idempotent seeders, no --force) ----
reference = ["seed_levels", "seed_level_privileges", "seed_actions", "seed_interests", "seed_experience_actions",
             "seed_vip_levels", "seed_nepal_geo", "seed_delivery_options", "seed_categories"]
steps = [run(c) for c in reference]

# ---- 2. Disposable dev content via NepoLive's own dev seeders (additive, small counts, no --force) ----
s = args["scale"]
already = isinstance(before.get("ScrollReels.Reel"), int) and before["ScrollReels.Reel"] >= s["reels"] and \
    isinstance(before.get("Ecommerce.Product"), int) and before["Ecommerce.Product"] >= s["products"]
if already:
    steps.append({"cmd": "dev-content", "ok": True, "warnings": ["skipped: content already at or above requested scale"]})
else:
  steps += [
    run("seed_dev_users", count=s["users"]),
    run("seed_dev_vendors", count=s["vendors"]),
    run("seed_dev_products", count=s["products"], min_variants=1, max_variants=3, images_per_product=2, reviews_per_product=2),
    run("seed_dev_social"),
    run("seed_dev_streams", count=s["streams"]),
    run("seed_dev_reels", count=s["reels"], likes_per_reel=6, comments_per_reel=3, product_link_rate=0.5),
  ]

# ---- 3. Synthetic, label-free local media (uploaded to the isolated MinIO by the host script) ----
square, portrait = args.get("squareImages", []), args.get("portraitImages", [])
media_error = args.get("mediaError")

local_hosts = {urlparse(u).hostname for u in square + portrait if u}
IMAGE_CDNS = {"images.unsplash.com", "i.pravatar.cc", "picsum.photos", "images.pexels.com", "cdn.pixabay.com"}
CONTENT_APPS = {"ScrollReels", "Ecommerce", "UserManagement", "LiveEntertainment", "Engagement", "Search"}
def is_remote(value):
    if not isinstance(value, str) or not re.match(r"^https?://", value): return False
    host = urlparse(value).hostname or ""
    return host not in local_hosts and host not in ("localhost", "127.0.0.1")
def is_remote_image(value):
    # Only image-like URLs are swapped; animations (SVGA/Lottie), audio and documents are left untouched.
    if not is_remote(value): return False
    p = urlparse(value)
    return (p.hostname or "") in IMAGE_CDNS or bool(re.search(r"\.(jpe?g|png|webp|gif)$", p.path, re.I))
def local_for(value, pool):
    return pool[int(hashlib.sha256(value.encode()).hexdigest(), 16) % len(pool)]

rewritten = {}
reels_converted = 0
if square and portrait:
    Reel = apps.get_model("ScrollReels", "Reel"); ReelImage = apps.get_model("ScrollReels", "ReelImage")
    # 3a. Video reels pointing at external sample videos become local photo reels (native players cannot use the
    #     pinned local certificate, and local builds must not depend on public CDNs).
    with transaction.atomic():
        for reel in Reel.objects.filter(media_type="video").exclude(video_url=""):
            if not is_remote(reel.video_url): continue
            n = 1 + int(hashlib.sha256(str(reel.pk).encode()).hexdigest(), 16) % 3
            imgs = [local_for(f"{reel.pk}-{k}", portrait) for k in range(n)]
            if not ReelImage.objects.filter(reel=reel).exists():
                ReelImage.objects.bulk_create([ReelImage(reel=reel, image_url=u, position=k, width=540, height=960) for k, u in enumerate(imgs)])
            reel.media_type = "photo"; reel.video_url = ""; reel.source_video_url = ""
            reel.thumbnail_url = imgs[0]
            reel.save(update_fields=["media_type", "video_url", "source_video_url", "thumbnail_url"])
            reels_converted += 1
    # 3b. Every other remote media URL in media-like fields becomes a local synthetic image.
    for m in apps.get_models():
        if m._meta.proxy or not m._meta.managed or m._meta.app_label not in CONTENT_APPS: continue
        label = f"{m._meta.app_label}.{m.__name__}"
        for f in m._meta.concrete_fields:
            if not MEDIA_FIELD.search(f.name): continue
            pool = portrait if "reel" in label.lower() else square
            try:
                if isinstance(f, (models.CharField, models.TextField)):
                    qs = m.objects.filter(**{f.name + "__regex": r"^https?://"}).only("pk", f.name)
                    batch = []
                    for obj in qs.iterator(chunk_size=500):
                        v = getattr(obj, f.name)
                        if is_remote_image(v):
                            setattr(obj, f.name, local_for(v, pool)); batch.append(obj)
                    if batch:
                        m.objects.bulk_update(batch, [f.name], batch_size=500)
                        rewritten[f"{label}.{f.name}"] = len(batch)
                elif isinstance(f, models.JSONField):
                    batch = []
                    def swap(v):
                        if isinstance(v, str): return local_for(v, pool) if is_remote_image(v) else v
                        if isinstance(v, list): return [swap(x) for x in v]
                        if isinstance(v, dict): return {k: swap(x) for k, x in v.items()}
                        return v
                    for obj in m.objects.exclude(**{f.name + "__isnull": True}).only("pk", f.name).iterator(chunk_size=500):
                        v = getattr(obj, f.name); nv = swap(v)
                        if nv != v:
                            setattr(obj, f.name, nv); batch.append(obj)
                    if batch:
                        m.objects.bulk_update(batch, [f.name], batch_size=500)
                        rewritten[f"{label}.{f.name}"] = len(batch)
            except Exception as e:
                rewritten[f"{label}.{f.name}"] = "error:" + type(e).__name__

print("TA_FIXTURES " + json.dumps({
    "before": before, "after": counts(), "steps": steps, "localImages": len(square) + len(portrait),
    "localMediaHosts": sorted(h for h in local_hosts if h), "mediaError": media_error,
    "reelsConvertedToLocalPhoto": reels_converted, "remoteMediaRewritten": rewritten,
}))
'''

def png(w, h, seed):
    """Label-free synthetic PNG: vertical gradient plus one inverted disc (deterministic per seed)."""
    rnd = random.Random(seed)
    c1 = [rnd.randint(40, 220) for _ in range(3)]; c2 = [rnd.randint(40, 220) for _ in range(3)]
    cx, cy, r = rnd.randint(w // 4, 3 * w // 4), rnd.randint(h // 4, 3 * h // 4), rnd.randint(min(w, h) // 8, min(w, h) // 3)
    rows = bytearray()
    for y in range(h):
        t = y / max(1, h - 1)
        base = bytes(int(c1[i] * (1 - t) + c2[i] * t) for i in range(3))
        row = bytearray(base * w)
        dy = y - cy
        if abs(dy) < r:
            half = int((r * r - dy * dy) ** 0.5)
            x0, x1 = max(0, cx - half), min(w, cx + half)
            row[x0 * 3:x1 * 3] = bytes(255 - v for v in base) * (x1 - x0)
        rows += b"\x00" + row
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(bytes(rows), 6)) + chunk(b"IEND", b"")


# Mirrors nepolive-infra scripts/bootstrap.sh step 7 (bucket creation) inside the isolated MinIO container.
# Credentials are expanded by the container's own shell from its environment; they never reach this process.
MC = 'export MC_HOST_ta="http://$MINIO_ROOT_USER:$MINIO_ROOT_PASSWORD@127.0.0.1:9000"; '


def minio(cmd, data=None):
    return subprocess.run(['podman', 'exec', '-i', MINIO, 'sh', '-c', MC + cmd], input=data, capture_output=True, timeout=120)


def upload_media(media_base):
    boot = minio('mc mb --ignore-existing ta/nepolive-media >/dev/null && mc mb --ignore-existing ta/nepolive-music >/dev/null && '
                 'mc anonymous set download ta/nepolive-media >/dev/null && mc anonymous set none ta/nepolive-music >/dev/null && echo ok')
    if boot.returncode or b'ok' not in boot.stdout:
        return [], [], 'MinIO bucket bootstrap failed'
    out = {'square': [], 'portrait': []}
    for kind, (w, h, n) in {'square': (480, 480, 8), 'portrait': (540, 960, 6)}.items():
        for i in range(n):
            data = png(w, h, f'ta-{kind}-{i}')
            key = f'ta-fixtures/{hashlib.sha256(data).hexdigest()[:32]}.png'
            put = minio(f'mc pipe --attr "Content-Type=image/png" ta/nepolive-media/{key} >/dev/null && echo ok', data)
            if put.returncode or b'ok' not in put.stdout:
                return [], [], 'MinIO upload failed'
            out[kind].append(f'{media_base}/{key}')
    return out['square'], out['portrait'], None


SCALES = {
    'small': {'users': 30, 'vendors': 6, 'products': 40, 'streams': 8, 'reels': 30},
    'medium': {'users': 80, 'vendors': 15, 'products': 150, 'streams': 20, 'reels': 90},
}


def main():
    argv = sys.argv[1:]
    scale = argv[argv.index('--scale') + 1] if '--scale' in argv else 'small'
    if scale not in SCALES:
        sys.exit('unknown --scale')
    report = pathlib.Path(argv[argv.index('--report') + 1]) if '--report' in argv else None
    media_base = argv[argv.index('--media-base') + 1] if '--media-base' in argv else 'https://localhost:8443/media/nepolive-media'
    if not media_base.startswith(('https://localhost:', 'https://127.0.0.1:')):
        sys.exit('--media-base must be a loopback HTTPS origin')
    for name in (CONTAINER, MINIO):
        project = subprocess.run(['podman', 'inspect', name, '--format', '{{index .Config.Labels "com.docker.compose.project"}}'], capture_output=True, text=True)
        if project.returncode or project.stdout.strip() != PROJECT:
            sys.exit(f'{name} is not part of the isolated {PROJECT} project; refusing to seed')
    dry = '--dry-run' in argv
    square, portrait, media_error = ([], [], None) if dry else upload_media(media_base)
    payload = json.dumps({'scale': SCALES[scale], 'dryRun': dry, 'squareImages': square, 'portraitImages': portrait, 'mediaError': media_error})
    r = subprocess.run(['podman', 'exec', '-i', CONTAINER, 'python', 'manage.py', 'shell', '-c', DJANGO],
                       input=payload, capture_output=True, text=True, timeout=1800)
    line = next((l for l in r.stdout.splitlines() if l.startswith('TA_FIXTURES ')), None)
    if r.returncode or not line:
        tail = '\n'.join(l for l in r.stderr.splitlines() if 'Traceback' in l or 'Error' in l or 'refusing' in l)[-600:]
        sys.exit('fixture seeding failed: ' + tail)
    result = json.loads(line[len('TA_FIXTURES '):])
    result['container'] = CONTAINER
    result['scale'] = scale
    text = json.dumps(result, indent=2)
    if report:
        report.parent.mkdir(parents=True, exist_ok=True)
        report.write_text(text + '\n')
    print(text)


if __name__ == '__main__':
    main()
