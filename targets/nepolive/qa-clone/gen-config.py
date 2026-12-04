#!/usr/bin/env python3
"""Synthetic configuration for the `qa-clone` lane (compose project `nepolive-qa`, docs/fleet/DECISIONS.md D-9).

  gen-config.py                 write (or complete) the env files in $QA_CONFIG_DIR; existing values are kept
  gen-config.py --check         discover variable NAMES in the NepoLive sources and list the ones this recipe
                                does not resolve (exit 1 if any)
  gen-config.py render-nginx [--admin]
                                copy staging's nginx template into $QA_CONFIG_DIR/nginx; without --admin the admin
                                upstream points at a closed loopback port (nginx refuses to start on an unknown host)
  gen-config.py inert-list      print the inert provider table (names and the inert value kind, never secrets)

Rules (CONTRACTS.md section 3, D-9):
- Variable names come only from settings code (os.getenv / os.environ / config(...)), compose `environment:` keys and
  `env_file` references. No `.env*` file is ever opened, listed for content or copied: the discovery walk skips them.
- Internal services (Postgres, RabbitMQ, MinIO, the Django SECRET_KEY that also signs the HS256 JWTs) get random values.
- Email goes to Mailpit. Every third-party provider is empty or points at a closed loopback port, with its flag off.
- Output files are mode 0600 in a 0700 directory. Only names are printed, never values.
"""
import json
import os
import re
import secrets
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
CONFIG_DIR = Path(os.environ.get('QA_CONFIG_DIR') or Path.home() / '.config/nepolive-qa')
QA_SRC = Path(os.environ.get('QA_SRC') or Path.home() / 'qa-src')
ORIGIN = 'https://localhost:9443'
# A closed port inside each container: a provider URL that can never connect (the app network has no egress either).
BLACKHOLE = 'http://127.0.0.1:9/qa-clone-inert'
INTERNAL_FILE = 'internal.json'

# ---------------------------------------------------------------------------------------------------------------------
# Inert third-party providers. Every name here is written with exactly this value into every service env file that
# reads it. `''` means "unset": the code paths check for an empty value and disable the feature (see README.md).
# ---------------------------------------------------------------------------------------------------------------------
INERT = {
    # SMS / phone OTP
    'AAKASH_SMS_AUTH_TOKEN': ('', 'sms'),
    'SPARROW_SMS_TOKEN': ('', 'sms'),
    'SPARROW_SMS_FROM': ('', 'sms'),
    # Transactional email API (email itself goes to Mailpit over SMTP)
    'RESEND_API_KEY': ('', 'email-api'),
    # Push: Firebase Cloud Messaging and APNs (VoIP)
    'FIREBASE_CREDENTIALS': ('', 'push'),
    'FIREBASE_CREDENTIALS_FILE': ('', 'push'),
    'FIREBASE_DATABASE_URL': ('', 'push'),
    'FIREBASE_STORAGE_BUCKET': ('', 'push'),
    'APNS_KEY_ID': ('', 'push'),
    'APNS_TEAM_ID': ('', 'push'),
    'APNS_VOIP_TOPIC': ('', 'push'),
    'APNS_KEY_FILE': ('', 'push'),
    'APNS_AUTH_KEY_PATH': ('', 'push'),
    # Payments
    'ESEWA_MERCHANT_ID': ('', 'payments'),
    'ESEWA_MERCHANT_SECRET': ('', 'payments'),
    'ESEWA_API_URL': (BLACKHOLE, 'payments'),
    'KHALTI_SECRET_KEY': ('', 'payments'),
    'PAYPAL_CLIENT_ID': ('', 'payments'),
    'PAYPAL_CLIENT_SECRET': ('', 'payments'),
    'PAYPAL_API_URL': (BLACKHOLE, 'payments'),
    'PAYPAL_API_BASE': (BLACKHOLE, 'payments'),
    'STRIPE_PUBLISHABLE_KEY': ('', 'payments'),
    'STRIPE_SECRET_KEY': ('', 'payments'),
    'STRIPE_WEBHOOK_SECRET': ('', 'payments'),
    # Streaming / RTC (live video, PK battles, beauty filters, call relays)
    'TENCENT_TRTC_SDK_APP_ID': ('', 'streaming'),
    'TENCENT_TRTC_SECRET_KEY': ('', 'streaming'),
    'TENCENT_BEAUTY_APP_ID': ('', 'streaming'),
    'TENCENT_BEAUTY_LICENSE_KEY': ('', 'streaming'),
    'TENCENT_BEAUTY_LICENSE_URL': ('', 'streaming'),
    'ANTMEDIA_SERVER_URL': (BLACKHOLE, 'streaming'),
    'ANTMEDIA_REST_JWT_SECRET': ('', 'streaming'),
    'TURN_URLS': ('', 'streaming'),
    'TURN_SHARED_SECRET': ('', 'streaming'),
    'WEBRTC_TURN_URL': ('', 'streaming'),
    'WEBRTC_TURN_SHARED_SECRET': ('', 'streaming'),
    'WEBRTC_ICE_SERVERS_JSON': ('', 'streaming'),
    'ICE_SERVERS_JSON': ('', 'streaming'),
    'WEBRTC_STUN_URLS': ('', 'streaming'),
    'STUN_URLS': ('', 'streaming'),
    # OAuth / social sign-in
    'GOOGLE_CLIENT_ID': ('', 'oauth'),
    'GOOGLE_CLIENT_IDS': ('', 'oauth'),
    'GOOGLE_CLIENT_SECRET': ('', 'oauth'),
    'GOOGLE_REDIRECT_URI': ('', 'oauth'),
    'FACEBOOK_APP_ID': ('', 'oauth'),
    'FACEBOOK_APP_SECRET': ('', 'oauth'),
    'APPLE_TEAM_ID': ('', 'oauth'),
    'APPLE_KEY_ID': ('', 'oauth'),
    'APPLE_PRIVATE_KEY': ('', 'oauth'),
    'APPLE_CLIENT_ID': ('', 'oauth'),
    'APPLE_CLIENT_IDS': ('', 'oauth'),
    'APPLE_APP_ID': ('', 'oauth'),
    'APPLE_BUNDLE_IDS': ('', 'oauth'),
    'APPLE_SERVICE_ID': ('', 'oauth'),
    # Cloud storage outside the in-stack MinIO
    'R2_PUBLIC_URL': ('', 'storage'),
    'CHAT_R2_ACCESS_KEY_ID': ('', 'storage'),
    'CHAT_R2_SECRET_ACCESS_KEY': ('', 'storage'),
    'CHAT_R2_BUCKET': ('', 'storage'),
    'CHAT_R2_ENDPOINT_URL': ('', 'storage'),
    # Error reporting / analytics: no code at the recorded SHAs reads these; written empty in case a rebuild adds them.
    'SENTRY_DSN': ('', 'telemetry'),
    'SENTRY_ENVIRONMENT': ('', 'telemetry'),
    # Money-moving feature flags: off (this is also the code default).
    'AGENCY_PROMOTION_REWARD_CREDITING_ENABLED': ('false', 'payments'),
    'AGENCY_SALARY_PAYOUT_ENABLED': ('false', 'payments'),
}

# Names left at the code default on purpose (tunables, queue names, commented-out code, test-only switches). They hold
# no credential. Staging may override some of them; the lead can mirror non-secret flags with flags.override.
CODE_DEFAULT = {
    'ACCOUNT_EMAIL_LOGO_URL', 'AFFILIATE_ATTRIBUTION_WINDOW_HOURS', 'AFFILIATE_MIN_PAYOUT_AMOUNT', 'APP_ENV',
    'CALL_NOTIFICATION_QUEUE', 'CHECK_TEXT_RATE', 'CONTENT_BANNED_WORDS', 'DEFAULT_PLATFORM_COMMISSION_PERCENT',
    'DIAMOND_NPR_VALUE', 'DISCOVERY_MIN_CREATORS', 'DISCOVERY_MIN_POSTS', 'DJANGO_ENV', 'ECOM_NEW_STORES_WINDOW_DAYS',
    'ENVIRONMENT', 'INVITE_LOOKUP_RATE', 'LEDGER_SHADOW_WRITE_ENABLED', 'LIVE_GUEST_PLAYBACK_ENABLED',
    'LIVE_ROOM_AUTH_ENFORCED', 'LIVE_STREAM_PRESENCE_TTL_SECONDS', 'MESSAGE_NOTIFICATION_QUEUE', 'MUSIC_LIBRARY_ENABLED',
    'MUSIC_SEED_MANIFEST', 'MUSIC_SIGNED_URL_TTL_SECONDS', 'NOTIFICATION_INBOX_PROJECTION', 'NOTIFICATION_INBOX_V2',
    'PHASE1_MODE', 'RESEND_TIMEOUT', 'SITE_NAME', 'TENCENT_LIVE_ADMIN', 'TENCENT_LIVE_REGION',
    'TENCENT_TRTC_USERSIG_EXPIRE_SECONDS', 'UPLOADED_SOUND_CREATE_RATE', 'UPLOADED_SOUND_PER_USER_LIMIT',
    'VALID_LIVE_SESSION_SECONDS', 'MESSAGING_DURABLE_EVENT_QUEUE', 'MESSAGING_OUTBOX_MAX_ATTEMPTS',
    'MESSAGING_OUTBOX_POLL_SECONDS', 'MESSAGING_OUTBOX_QUEUE', 'CELERY_TASK_DEFAULT_EXCHANGE', 'CELERY_TASK_DEFAULT_QUEUE',
    'CELERY_TASK_DEFAULT_ROUTING_KEY', 'CHANNEL_LAYER_CAPACITY', 'CHANNEL_LAYER_GROUP_EXPIRY_SECONDS',
    'CHANNEL_LAYER_MESSAGE_EXPIRY_SECONDS', 'REDIS_CONNECT_TIMEOUT_SECONDS', 'REDIS_SOCKET_TIMEOUT_SECONDS',
    'RABBITMQ_CONNECTION_ATTEMPTS', 'RABBITMQ_RETRY_DELAY', 'CHAT_R2_REGION', 'STRIPE_CURRENCY',
    'WEBRTC_TURN_CREDENTIAL_RATE_PER_MINUTE', 'WEBRTC_TURN_CREDENTIAL_TTL',
    # Commented-out code or test-only switches at the recorded SHAs.
    'NEPO_API_TOKEN', 'LIVE_CHAT_PATH', 'MESSAGE_SYSTEM_PATH', 'NEPOLIVE_TEST_USE_CONFIGURED_CACHE',
    'READ_REPLICA_SELECTION_STRATEGY',
    # Set by compose `environment:` (non-secret topology), not by the env files.
    'DJANGO_SETTINGS_MODULE', 'PYTHONUNBUFFERED',
    # Admin SPA build-time switches (Vite); the build args are in compose.yaml.
    'VITE_API_URL', 'VITE_BASE_PATH', 'VITE_DEBUG_MODE', 'VITE_ENABLE_API_LOGS', 'VITE_ENABLE_STARTUP_LOGS',
    'VITE_LOG_LEVEL', 'VITE_VERBOSE_STARTUP',
    # nginx template variables (non-secret, set in compose.yaml).
    'PUBLIC_HOST', 'APP_HOST', 'ADMIN_HOST', 'CODE_HOST', 'T3_GATEWAY', 'NGINX_TLS_CERTIFICATE',
    'NGINX_TLS_CERTIFICATE_KEY',
}
# Prefixes of pure tunables (rate limits, windows, page sizes). A name that looks like a credential never matches.
CODE_DEFAULT_PREFIXES = ('REELS_', 'HASHTAG_', 'SETTLEMENT_', 'CHAT_CALL_', 'CHAT_CONVERSATION_', 'CHAT_DISCONNECT_',
                         'CHAT_MAX_', 'CHAT_MEDIA_', 'CHAT_MESSAGE_', 'CHAT_RESUME_', 'CHAT_SOCKET_', 'CHAT_WS_',
                         'WEBRTC_TURN_CREDENTIAL_', 'WEBRTC_ICE_CANDIDATE_')
SECRETISH = re.compile(r'KEY|SECRET|TOKEN|PASSWORD|PASS\b|DSN|CREDENTIAL')
# Names the lead may set by hand in $QA_CONFIG_DIR/flags.override (non-secret behaviour flags only).
OVERRIDE_ALLOWED = re.compile(r'^(?:[A-Z0-9_]+_(?:ENABLED|ENFORCED|MODE|PERCENT|RATE|DAYS|HOURS|SECONDS|LIMIT|VERSION)'
                              r'|PHASE1_MODE|DJANGO_ENV|ENVIRONMENT|APP_ENV|REELS_[A-Z0-9_]+)$')


def internal_values():
    """Random credentials for in-stack services. Generated once, then kept (so volumes and env stay consistent)."""
    path = CONFIG_DIR / INTERNAL_FILE
    data = json.loads(path.read_text()) if path.exists() else {}
    wanted = {
        'postgres_user': lambda: 'nepolive_qa',
        'postgres_password': lambda: secrets.token_hex(24),
        'rabbitmq_user': lambda: 'nepolive_qa',
        'rabbitmq_password': lambda: secrets.token_hex(24),
        'minio_user': lambda: 'qa-minio-' + secrets.token_hex(4),
        'minio_password': lambda: secrets.token_hex(24),
        # Shared by API, messaging and chat: it signs and verifies the HS256 JWTs (SIMPLE_JWT.SIGNING_KEY).
        'django_secret_key': lambda: secrets.token_urlsafe(50),
        'admin_password': lambda: secrets.token_urlsafe(18),
    }
    changed = False
    for k, make in wanted.items():
        if not data.get(k):
            data[k] = make()
            changed = True
    if changed:
        write_private(path, json.dumps(data, indent=2) + '\n')
    return data


def env_files(v):
    """Every generated file, by name. Values only from `v` (random), fixed topology or the INERT table."""
    amqp = f"amqp://{v['rabbitmq_user']}:{v['rabbitmq_password']}@rabbitmq:5672"
    db = {'DB_ENGINE': 'django.db.backends.postgresql', 'DB_HOST': 'postgres', 'DB_PORT': '5432',
          'DB_USER': v['postgres_user'], 'DB_PASSWORD': v['postgres_password']}
    rabbit = {'RABBITMQ_HOST': 'rabbitmq', 'RABBITMQ_PORT': '5672', 'RABBITMQ_VHOST': '/',
              'RABBITMQ_USER': v['rabbitmq_user'], 'RABBITMQ_USERNAME': v['rabbitmq_user'],
              'RABBITMQ_PASSWORD': v['rabbitmq_password'], 'RMQ_USER': v['rabbitmq_user'],
              'RMQ_PASS': v['rabbitmq_password'], 'RABBITMQ_URL': amqp + '/%2F'}
    mail = {'EMAIL_BACKEND': 'django.core.mail.backends.smtp.EmailBackend', 'EMAIL_HOST': 'mailpit',
            'EMAIL_PORT': '1025', 'EMAIL_USE_TLS': 'False', 'EMAIL_HOST_USER': '', 'EMAIL_HOST_PASSWORD': '',
            'DEFAULT_FROM_EMAIL': 'NepoLive QA <no-reply@qa-clone.invalid>'}
    s3 = {'AWS_ACCESS_KEY_ID': v['minio_user'], 'AWS_SECRET_ACCESS_KEY': v['minio_password'],
          'AWS_STORAGE_BUCKET_NAME': 'nepolive-media', 'AWS_REGION': 'us-east-1', 'AWS_S3_REGION_NAME': 'us-east-1',
          'AWS_S3_ENDPOINT_URL': 'http://minio:9000', 'AWS_S3_PUBLIC_URL': f'{ORIGIN}/media/nepolive-media',
          'AWS_S3_ADDRESSING_STYLE': 'path', 'AWS_S3_SIGNATURE_VERSION': 's3v4', 'AWS_QUERYSTRING_AUTH': 'False'}
    django = {'SECRET_KEY': v['django_secret_key'], 'DEBUG': 'False',
              'DJANGO_ALLOWED_HOSTS': 'localhost 127.0.0.1 0.0.0.0 nepolive-api nepolive-messaging nepolive-chat'}
    nepo_api = {'NEPO_API_URL': 'http://nepolive-api:8000/api/v1/usermanagement'}

    server = {**django, **db, 'DB_NAME': 'nepolive_db', 'REDIS_HOST': 'redis', **rabbit, **mail, **s3,
              'CELERY_BROKER_URL': amqp + '//', 'CELERY_RESULT_BACKEND': 'redis://redis:6379/0',
              'CELERY_BEAT_SCHEDULER': 'django_celery_beat.schedulers:DatabaseScheduler',
              'CACHE_BACKEND': 'django_redis.cache.RedisCache', 'CACHE_LOCATION': 'redis://redis:6379/1',
              'FRONTEND_URL': ORIGIN, 'BASE_URL': ORIGIN, 'DEEPLINK_BASE_URL': ORIGIN,
              'LIVE_CHAT_SERVER_URL': 'http://nepolive-chat:8000',
              'MUSIC_PRIVATE_BUCKET_NAME': 'nepolive-music', 'MUSIC_S3_PUBLIC_ENDPOINT_URL': ORIGIN,
              'MUSIC_S3_ENDPOINT_URL': 'http://minio:9000', 'MUSIC_S3_ACCESS_KEY_ID': v['minio_user'],
              'MUSIC_S3_SECRET_ACCESS_KEY': v['minio_password'], 'MUSIC_S3_REGION_NAME': 'us-east-1',
              'MUSIC_COVER_PUBLIC_URL': f'{ORIGIN}/media/nepolive-media'}
    messaging = {**django, **db, 'PRIVATE_DB_NAME': 'private_message', 'REDIS_HOST': 'redis', 'REDIS_PORT': '6379',
                 **rabbit, **mail, **s3, **nepo_api, 'CELERY_BROKER_URL': amqp + '//',
                 'CELERY_RESULT_BACKEND': 'redis://redis:6379/0'}
    # Event Live chat keeps SQLite on its own volume (as on staging): DB_ENGINE stays unset on purpose.
    chat = {**django, 'CHAT_DB_NAME': '/var/lib/nepolive-chat/livechat_db', 'REDIS_HOST': 'redis',
            'REDIS_PORT': '6379', **rabbit, **nepo_api}
    for env in (server, messaging, chat):
        env.update({k: val for k, (val, _) in INERT.items()})
    server.update(read_overrides())
    return {
        'postgres.env': {'POSTGRES_USER': v['postgres_user'], 'POSTGRES_PASSWORD': v['postgres_password'],
                         'POSTGRES_DB': 'nepolive_db'},
        'rabbitmq.env': {'RABBITMQ_DEFAULT_USER': v['rabbitmq_user'], 'RABBITMQ_DEFAULT_PASS': v['rabbitmq_password']},
        'minio.env': {'MINIO_ROOT_USER': v['minio_user'], 'MINIO_ROOT_PASSWORD': v['minio_password'],
                      # mc inside the MinIO container (bucket bootstrap in up.sh) reads its alias from this variable.
                      'MC_HOST_qa': f"http://{v['minio_user']}:{v['minio_password']}@127.0.0.1:9000"},
        'server.env': server,
        'messaging.env': messaging,
        'chat.env': chat,
        'admin.credentials': {'ADMIN_USERNAME': 'qa-admin', 'ADMIN_EMAIL': 'qa-admin@qa-clone.invalid',
                              'ADMIN_PASSWORD': v['admin_password']},
    }


def read_overrides():
    """Optional non-secret behaviour flags the lead mirrors from staging by hand (NAME=value lines)."""
    path = CONFIG_DIR / 'flags.override'
    out = {}
    if not path.exists():
        return out
    for n, line in enumerate(path.read_text().splitlines(), 1):
        line = line.strip()
        if not line or line.startswith('#'):
            continue
        name, sep, value = line.partition('=')
        name = name.strip()
        if not sep or not OVERRIDE_ALLOWED.match(name) or SECRETISH.search(name) or name in INERT:
            sys.exit(f'flags.override line {n}: {name or "?"} is not an allowed non-secret behaviour flag')
        out[name] = value.strip()
    return out


def write_private(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    os.chmod(path.parent, 0o700)
    tmp = path.with_name(path.name + '.tmp')
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w') as f:
        f.write(text)
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


def env_line(k, val):
    if '\n' in val or '\r' in val:
        sys.exit(f'{k}: multi-line values are not allowed in env files')
    return f'{k}={val}\n'


def write_all():
    v = internal_values()
    for name, env in env_files(v).items():
        write_private(CONFIG_DIR / name, ''.join(env_line(k, val) for k, val in sorted(env.items())))
        print(f'{name}: {", ".join(sorted(env))}')
    htpasswd = CONFIG_DIR / 'nginx/bichitras.htpasswd'
    if not htpasswd.exists():
        # The nginx image refuses to start without a nonempty basic-auth file; `!` is no valid hash: nobody can log in.
        write_private(htpasswd, 'disabled:!\n')
    print(f'wrote {CONFIG_DIR} (mode 0600 files, values not printed)')


# --- discovery (names only) ------------------------------------------------------------------------------------------
NAME_PAT = re.compile(r"""(?:os\.getenv|os\.environ\.get|os\.environ\.setdefault|os\.environ\[|\benviron\.get|"""
                      r"""\b_env_[a-z_]+|\bconfig|\benv(?:\.[a-z]+)?|getenv)\(?\s*['"]([A-Z][A-Z0-9_]{2,})['"]""")
VITE_PAT = re.compile(r'import\.meta\.env\.(VITE_[A-Z0-9_]+)')
# Application code only: no tests, migrations, load scripts or VCS metadata.
SOURCES = {'server': ['Nepolive', 'apps'], 'chat': ['livechat', 'livechat_app'], 'messaging': ['config', 'chat'],
           'admin': ['src']}
SKIP_PARTS = {'tests', 'migrations', 'node_modules', 'load', '.' + 'git'}


def is_env_file(p: Path):
    return p.name.startswith('.env') or p.suffix == '.env'


def discover():
    found = {}
    for repo, roots in SOURCES.items():
        for root in roots:
            base = QA_SRC / repo / root
            if not base.is_dir():
                sys.exit(f'missing source tree {base} (set QA_SRC)')
            pattern = '*.py' if repo != 'admin' else '*.[jt]s*'
            for p in base.rglob(pattern):
                if SKIP_PARTS & set(p.parts) or p.name.startswith('test') or is_env_file(p):
                    continue
                text = p.read_text(errors='ignore')
                if repo != 'admin':  # commented-out settings are not read by the running code
                    text = '\n'.join(l for l in text.splitlines() if not l.lstrip().startswith('#'))
                for m in (VITE_PAT if repo == 'admin' else NAME_PAT).finditer(text):
                    found.setdefault(m.group(1), set()).add(repo)
    # Staging compose: `environment:` keys only (values and env_file contents are never read).
    compose = QA_SRC / 'infra/docker-compose.dev.yaml'
    in_env = False
    for line in compose.read_text().splitlines():
        stripped = line.strip()
        if re.match(r'^\s+environment:\s*$', line):
            in_env, indent = True, len(line) - len(line.lstrip())
            continue
        if in_env:
            cur = len(line) - len(line.lstrip())
            if stripped and cur <= indent:
                in_env = False
            else:
                m = re.match(r'^([A-Z][A-Z0-9_]+):', stripped)
                if m:
                    found.setdefault(m.group(1), set()).add('infra-compose')
    return found


def check():
    found = discover()
    files = env_files(internal_values_readonly())
    resolved = set().union(*(set(e) for e in files.values()))
    unresolved = []
    for name in sorted(found):
        if name in resolved or name in CODE_DEFAULT or name in INERT:
            continue
        if name.startswith(CODE_DEFAULT_PREFIXES) and not SECRETISH.search(name):
            continue
        unresolved.append(name)
    print(f'discovered {len(found)} names in {QA_SRC} (server, chat, messaging, admin, infra compose)')
    for name in unresolved:
        print(f'UNRESOLVED {name} ({", ".join(sorted(found[name]))})')
    if unresolved:
        return 1
    print('all discovered names are resolved (random, fixed, inert or code default)')
    return 0


def internal_values_readonly():
    """--check must not create secrets: use placeholders when nothing was generated yet."""
    path = CONFIG_DIR / INTERNAL_FILE
    if path.exists():
        return json.loads(path.read_text())
    return {k: 'x' for k in ('postgres_user', 'postgres_password', 'rabbitmq_user', 'rabbitmq_password', 'minio_user',
                             'minio_password', 'django_secret_key', 'admin_password')}


def render_nginx(admin: bool):
    src = QA_SRC / 'infra/nginx/dev.conf'
    text = src.read_text()
    upstream = 'server nepolive_admin:80;'
    if text.count(upstream) != 1:
        sys.exit(f'{src}: expected exactly one "{upstream}" line; review the template before rendering')
    if not admin:
        text = text.replace(upstream, 'server 127.0.0.1:9;  # qa-clone: admin profile off')
    out = CONFIG_DIR / 'nginx/default.conf.template'
    old = out.read_text() if out.exists() else None
    if old != text:
        write_private(out, text)
        os.chmod(out, 0o644)  # nginx reads it as the container's root (rootless: ta-svc); not secret
    print('changed' if old != text else 'unchanged')


def main(argv):
    if argv[:1] == ['--check']:
        return check()
    if argv[:1] == ['render-nginx']:
        return render_nginx('--admin' in argv[1:])
    if argv[:1] == ['inert-list']:
        for k, (val, kind) in INERT.items():
            print(f'{kind}\t{k}\t{"empty" if val == "" else ("closed-loopback-url" if val == BLACKHOLE else val)}')
        return 0
    if argv:
        sys.exit(__doc__)
    write_all()
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
