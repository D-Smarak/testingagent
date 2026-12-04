# `qa-clone`: a synthetic copy of NepoLive staging (task K3.1)

`qa-clone` is the `qa` lane from `docs/fleet/CONTRACTS.md` §3. It runs in Zone A2 on Contabo as `ta-svc`
(rootless Podman 4.9.3 with the docker-compose v2 provider), as compose project `nepolive-qa`. It runs the same code
as `staging-live`, built from read-only clones at the staging SHAs of record. Its data and configuration are all
synthetic (D-9), so destructive QA, resets and load can run there and never reach a real person or real money.

| File | Purpose |
|---|---|
| `compose.yaml` | the services: staging's `nepolive-infra/docker-compose.dev.yaml` with the changes listed in its header |
| `gen-config.py` | writes the synthetic env files; `--check` lists variable names it does not resolve |
| `gen-cert.sh` | the `localhost` certificate and its SHA-256 pin |
| `up.sh` / `down.sh` / `status.sh` / `reset.sh` | lifecycle (only as `ta-svc`; all idempotent) |
| `common.sh` | shared by the four lifecycle scripts |

## Layout on the host

| What | Where |
|---|---|
| NepoLive sources (read-only clones, committed code only) | `$QA_SRC` = `/home/ta-svc/qa-src/{server,chat,messaging,admin,infra}` |
| Generated config: env files, `internal.json`, `admin.credentials`, TLS key and certificate, the rendered nginx template, `build-manifest.json` | `$QA_CONFIG_DIR` = `~/.config/nepolive-qa/` (directory 0700, secret files 0600; never in git) |
| Data | named volumes `nepolive-qa_{postgres,redis,rabbitmq,minio}_data`, `nepolive-qa_messaging_{static,media}`, `nepolive-qa_chat_data`, `nepolive-qa_server_logs` |
| Images | `nepolive-qa-{server,messaging,chat,nginx,admin}:qa`, `nepolive-qa-minio:7aac2a2-77f82e1` (built locally, never pulled); `docker.io/library/{postgres:16-alpine,redis:7-alpine,rabbitmq:3.13-management-alpine}`, `docker.io/axllent/mailpit:latest` (pulled, the same tags as staging) |

No NepoLive `.env*` file is read, sourced, copied or mounted. The variable **names** come from settings code
(`os.getenv`, `os.environ`, `config(...)`), staging compose `environment:` keys and `env_file` references.
`up.sh` refuses to build if a `.env` file is present in a build context: the Django apps call
`load_dotenv(override=True)`, so such a file would ship in the image and override the synthetic configuration.
`up.sh` checks this by file name only and never opens the file. Note: the infra clone has a committed `.env.dev`.
Nothing here uses it, and it was not opened.

## Ports (all on loopback)

| Listener | What |
|---|---|
| `127.0.0.1:9443` | nginx TLS, the `qa-clone` origin `https://localhost:9443`. `tailscale serve --tcp` exposes it as `qa-clone-tailnet` (CONTRACTS.md §5); TLS still ends at this nginx, so the pin holds. |
| `127.0.0.1:19825` | Mailpit web UI and API (every email the stack sends) |

Nothing else is published: Postgres, Redis, RabbitMQ (including its management UI), MinIO, Mailpit SMTP, nginx
port 80 and every app port stay inside the stack. Reach a datastore with `podman exec`. Ports `9443` and `19825` do
not clash with staging (`9000`, `9001`, `55432`, `56379`, `55672`, `15673`, `11025`, `18025`) or with the
TestingAgent core stack.

**No egress.** Every service is on `nepolive-qa_internal`, a compose `internal` network with no route out of the
host. Only nginx and Mailpit also join `nepolive-qa_edge`, which they need to publish their loopback ports. Inert
values are the first line of defence. The network is the second: a provider call that slipped through still cannot
leave the host. `status.sh` proves this on every run. Set `QA_INTERNAL_NETWORK=false` only to debug a networking
fault, never for test runs.

## What is inert, and why

Staging's configuration holds live credentials. With them, a fuzz or load run would send real SMS, email and push
notifications to real testers, and call payment and streaming providers (CONTRACTS.md §3). `gen-config.py` writes
every name below into `server.env`, `messaging.env` and `chat.env`. Each one is either empty, which the code treats
as "not configured" and so disables the feature, or a closed loopback URL `http://127.0.0.1:9/qa-clone-inert`, which
refuses at once. `python3 gen-config.py inert-list` prints this table, and the unit test checks that it and this
README agree.

| Kind | Variables | Effect in `qa-clone` |
|---|---|---|
| SMS / phone OTP | `AAKASH_SMS_AUTH_TOKEN`, `SPARROW_SMS_TOKEN`, `SPARROW_SMS_FROM` | `send_verification_sms` returns "not configured": no SMS, so phone-OTP sign-up and phone password reset cannot complete. Use email accounts. |
| Email API | `RESEND_API_KEY` | `EMAIL_BACKEND` is Django SMTP to `mailpit:1025`. Every email (verification codes included) lands in Mailpit. |
| Push | `FIREBASE_CREDENTIALS`, `FIREBASE_CREDENTIALS_FILE`, `FIREBASE_DATABASE_URL`, `FIREBASE_STORAGE_BUCKET`, `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_VOIP_TOPIC`, `APNS_KEY_FILE`, `APNS_AUTH_KEY_PATH` | Firebase Admin is never initialised (no credentials, and no `/run/secrets` file is mounted), and APNs VoIP skips (it needs all four values). Notifications are still written to the in-app inbox, but none is pushed. |
| Payments | `ESEWA_MERCHANT_ID`, `ESEWA_MERCHANT_SECRET`, `ESEWA_API_URL`, `KHALTI_SECRET_KEY`, `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `PAYPAL_API_URL`, `PAYPAL_API_BASE`, `STRIPE_PUBLISHABLE_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `AGENCY_PROMOTION_REWARD_CREDITING_ENABLED`, `AGENCY_SALARY_PAYOUT_ENABLED` | Gateway verification fails: no key, and a closed URL. Khalti's URL is hard-coded, and only the no-egress network stops it. Wallet top-ups through a gateway cannot succeed. Agency payout flags are off. |
| Streaming / RTC | `TENCENT_TRTC_SDK_APP_ID`, `TENCENT_TRTC_SECRET_KEY`, `TENCENT_BEAUTY_APP_ID`, `TENCENT_BEAUTY_LICENSE_KEY`, `TENCENT_BEAUTY_LICENSE_URL`, `ANTMEDIA_SERVER_URL`, `ANTMEDIA_REST_JWT_SECRET`, `TURN_URLS`, `TURN_SHARED_SECRET`, `WEBRTC_TURN_URL`, `WEBRTC_TURN_SHARED_SECRET`, `WEBRTC_ICE_SERVERS_JSON`, `ICE_SERVERS_JSON`, `WEBRTC_STUN_URLS`, `STUN_URLS` | No TRTC UserSig, no Ant Media broadcast, no TURN or STUN in the ICE configuration. Going live, PK battles and 1:1 calls cannot connect media. Their API and signalling paths still run. |
| OAuth / social sign-in | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_IDS`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`, `FACEBOOK_APP_ID`, `FACEBOOK_APP_SECRET`, `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY`, `APPLE_CLIENT_ID`, `APPLE_CLIENT_IDS`, `APPLE_APP_ID`, `APPLE_BUNDLE_IDS`, `APPLE_SERVICE_ID` | Google, Facebook and Apple sign-in are refused. Email and password sign-in works. |
| Cloud storage outside MinIO | `R2_PUBLIC_URL`, `CHAT_R2_ACCESS_KEY_ID`, `CHAT_R2_SECRET_ACCESS_KEY`, `CHAT_R2_BUCKET`, `CHAT_R2_ENDPOINT_URL` | All media goes to the in-stack MinIO (`nepolive-media`: public read through nginx `/media/`; `nepolive-music`: private, signed URLs). |
| Error reporting / analytics | `SENTRY_DSN`, `SENTRY_ENVIRONMENT` | The code at the recorded SHAs reads neither. They are written empty in case a rebuild adds Sentry. The admin SPA has no analytics keys. |

Internal services get random values, generated once and then kept in `internal.json`: the Postgres password, the
RabbitMQ password, the MinIO root user and password, the Django `SECRET_KEY` (shared by the API, messaging and chat,
because it signs and verifies the HS256 JWTs), and the superadmin password. Redis has no password, as on staging:
the chat and messaging channel layers take only `REDIS_HOST`/`REDIS_PORT`. It is not published, and only the internal
network reaches it. `user_data_consumer` defaults `RABBITMQ_HOST` to a public IP address in code. `server.env` always
sets it to `rabbitmq`.

Behaviour flags with no credential (for example `PHASE1_MODE`, `REELS_FYP_*`, `LIVE_ROOM_AUTH_ENFORCED`,
`MUSIC_LIBRARY_ENABLED`, `DJANGO_ENV`) are left at the code default. To mirror a staging value, put
`NAME=value` lines in `$QA_CONFIG_DIR/flags.override`. `gen-config.py` accepts only names shaped like non-secret
flags and refuses any credential-like name or inert name. Then run `up.sh` again.

## Resource budget

The memory limits add up to **8.5 GiB** for the steady state (17 long-running containers), plus 256 MiB for the
messaging migration while it runs, and 128 MiB with `--admin`: **at most 8.9 GiB**. The biggest are the API (2 GiB),
Postgres (1 GiB) and the Celery worker (768 MiB). Staging's own limits for the same services add up to about 12 GiB;
`qa-clone` holds synthetic data only. The CPU limits are per-service caps (API 2, Postgres, Celery worker and
messaging 1 each, the rest 0.25 to 0.5). They add up to about 10 CPUs, but they are not reservations: the hard ceiling
is the `ta-svc` user slice (8 CPUs, 20 GiB, `MemorySwapMax=0`; CONTRACTS.md §2), which `qa-clone` shares with the
TestingAgent core. Per-service CPU limits need the `cpu` cgroup controller delegated to `ta-svc` (task C4);
`up.sh` warns if it is not. Image builds (pip, npm, and Go for MinIO) need more memory than run time. Build when no
heavy job runs.

## Bring-up (as `ta-svc`)

```bash
cd <runtime checkout>/targets/nepolive/qa-clone
./up.sh             # add --admin for the admin SPA at /superadmin/; --rebuild to force image builds
./status.sh         # every check must say ok
```

`up.sh` checks each clone (it must be a git checkout with no changes and no `.env`). It then writes the config,
makes or keeps the certificate, builds the images when the source SHAs changed (MinIO from the same pinned upstream
commits as staging), runs `compose up`, and waits until every container is healthy. On a fresh database the API
takes up to 10 minutes. Then it creates the MinIO buckets, checks that no migration is unapplied (`migrate --check`;
the API, messaging and chat containers migrate at start), and creates or updates the synthetic superadmin
`qa-admin@qa-clone.invalid` with staging's own `infra/scripts/bootstrap_admin.py`. The password is in
`$QA_CONFIG_DIR/admin.credentials` and is never printed. Synthetic test users and fixtures come in task K3.2.

`down.sh` removes the containers and keeps the data. `reset.sh --yes` removes the containers and every
`nepolive-qa_*` volume; `--new-secrets` also discards the generated credentials. The certificate, and so the pin, is
kept. After a reset, run `up.sh` again.

## TLS pin

`gen-cert.sh` (which `up.sh` runs) makes a self-signed RSA 3072 certificate for `localhost` and `127.0.0.1`
(825 days). It prints the SHA-256 of the DER certificate, the value for `targets/nepolive/project.json` →
`environments.qa-clone.tls.pinnedSha256` (task F3.1). It keeps an existing valid certificate, so the pin stays
stable. `gen-cert.sh --force` rotates it; every pin must then be updated.

## Verification

`status.sh` checks all of the following:
- every container is `healthy`, and the one-shot `nepolive_qa_messaging_migrate` exited 0;
- every published port and listener is `127.0.0.1` (only `:9443` and `:19825`);
- the certificate served on `127.0.0.1:9443` matches `tls/pin.sha256`;
- `https://localhost:9443/nginx-health`, `https://localhost:9443/api/schema/` and `http://127.0.0.1:19825/readyz`
  answer 200, and so does `https://localhost:9443/superadmin/` with `--admin`;
- the API and messaging containers cannot open a connection to the internet.

The same checks by hand: `curl --cacert ~/.config/nepolive-qa/tls/fullchain.pem https://localhost:9443/nginx-health`,
and `ss -ltn` showing `127.0.0.1:9443` and `127.0.0.1:19825` only. From another fleet host, after the TCP forward
(M4.2): `openssl s_client -connect 127.0.0.1:9443 -servername localhost` shows the pinned certificate.

## Rebuilding at new staging SHAs

1. Refresh the "staging-live, deployed commits" table in `docs/fleet/sites/contabo/SITE_REPORT.md` (CONTRACTS.md §3).
2. As the `contabo` agent, update each read-only clone in `/home/ta-svc/qa-src/<name>` to the new commit of record,
   from the local checkouts and worktrees on the host (D-17: no push, no mirror). Use `git fetch` from that local
   path, then `git checkout --detach <sha>`. A clone carries committed objects only.
3. As `ta-svc`: `python3 gen-config.py --check`. Any `UNRESOLVED` name is new in the code. Add it to the inert table,
   the generated values or the code-default list (with a reason), and to this README if it is inert.
4. As `ta-svc`: `./up.sh`. It rebuilds because the SHAs changed. Then run `./status.sh`. `build-manifest.json`
   records the SHAs the images came from.
5. If staging's compose or nginx config changed, compare `compose.yaml` with the new `docker-compose.dev.yaml`.
   `render-nginx` fails on purpose if the admin upstream line it rewrites is no longer there exactly once.

## Known differences from staging

- **Uncommitted staging changes are not included.** `qa-clone` builds from committed code at the SHAs of record.
  Where staging runs uncommitted files in a build context, `qa-clone` differs (SITE_REPORT.md counts them).
- **Every provider in the table above is inert.** So SMS OTP, push delivery, payment gateways, live video and call
  media, social sign-in and the Resend API do not work. Everything else runs the staging code.
- **No egress**: any code path that calls the internet fails fast (for example Khalti verification and Google token
  verification).
- **Origin with a port.** Staging serves on 443. Here nginx forwards `Host: localhost` without the port, so these
  break: signed private-music URLs (the SigV4 host includes `:9443`, MinIO sees `localhost`), and the Django
  `/admin/` login form (CSRF origin check). The API, the admin SPA, WebSockets and public media work.
- **The code vhost** (`CODE_HOST`, T3 on staging) points at a closed port inside nginx, with a basic-auth file that
  holds no valid hash. `PUBLIC_HOST` is `localhost`, `APP_HOST` `app.localhost`, `ADMIN_HOST` `admin.localhost`.
- **Behaviour flags** that staging sets in its env file are at the code default unless mirrored in `flags.override`.
- **Smaller limits** (see the resource budget). The Celery, Daphne and gunicorn commands are the same as staging.
- **The admin SPA** runs only with `--admin`. Without it, `/superadmin/` answers 502.
- **Data**: fresh volumes, no copy of staging data (Class 1 never comes here). Event Live chat state is SQLite on the
  `nepolive-qa_chat_data` volume, as on staging.
