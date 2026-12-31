#!/usr/bin/env bash
# Start of the image Containerfile.ci: brings up a private TestingAgent on the loopback addresses it always uses, then runs
# `testingagent ci` with the given arguments. Exit code 2 when TestingAgent does not start.
set -Eeuo pipefail
APP=/app LOGS=/app/.state/logs DATA=/app/.state/ci WORK=$PWD
accounts=${TESTINGAGENT_CI_ACCOUNTS:-}
unset TESTINGAGENT_CI_ACCOUNTS # only the command at the end needs the sign-ins, not the services
case ${1:-} in
  '') echo 'Wrong use: the first argument is the name of the project' >&2; exit 4 ;; # an unset variable must not look like a pass
  -h | --help) exec "$APP/bin/testingagent" ci --help ;;
esac

failed() {
  echo "TestingAgent did not start: $1" >&2
  tail -n 15 "$LOGS/$2.log" >&2 || true
  exit 2
}
trap 'failed "an unexpected error in line $LINENO" setup' ERR
wait_for() { # name, log, command...
  local name=$1 log=$2; shift 2
  for _ in $(seq 240); do "$@" >/dev/null 2>&1 && return; sleep 0.25; done
  failed "$name does not answer" "$log"
}
mkdir -p "$LOGS" "$DATA"
cd "$APP"
export TESTINGAGENT_WORKSPACE_ROOTS="work=$WORK"

python3 - >"$LOGS/setup.log" 2>&1 <<'PY'
import json, sys
sys.path.insert(0, 'scripts')
import infra
s = infra.runtime_config()
infra.private('seaweed-s3.json', json.dumps({'identities': [{'name': 'testingagent', 'credentials': [{'accessKey': s['s3AccessKey'], 'secretKey': s['s3SecretKey']}],
                                                              'actions': ['Admin', 'Read', 'Write', 'List', 'Tagging']}]}))
infra.private('database-password', s['databasePassword'])
PY
cat >"$DATA/openbao.hcl" <<'HCL'
disable_mlock = true
listener "tcp" {
  address = "127.0.0.1:18200"
  tls_disable = 1
}
storage "inmem" {}
HCL

pg=$(echo /usr/lib/postgresql/*/bin)
"$pg/initdb" -D "$DATA/postgres" -U testingagent --pwfile=.secrets/database-password -A scram-sha-256 -E UTF8 --locale=C.UTF-8 >>"$LOGS/setup.log" 2>&1
# Nothing here outlives the container, so writing safely to the disk would only cost time.
"$pg/postgres" -D "$DATA/postgres" -h 127.0.0.1 -p 15432 -k "$DATA" -c fsync=off -c full_page_writes=off -c synchronous_commit=off >"$LOGS/postgres.log" 2>&1 &
# Own port numbers for its inner parts: with --network host the usual ones (8080, 8888) may belong to the app under test.
mkdir -p "$DATA/weed"
GOMEMLIMIT=240MiB weed server -s3 -dir="$DATA/weed" -ip=127.0.0.1 -ip.bind=127.0.0.1 -s3.config=.secrets/seaweed-s3.json -s3.port=18333 -s3.port.iceberg=0 -s3.port.lance=0 \
  -master.port=28334 -volume.port=28335 -filer.port=28336 -master.volumeSizeLimitMB=256 -volume.max=32 -master.telemetry=false >"$LOGS/seaweedfs.log" 2>&1 &
bao server -config="$DATA/openbao.hcl" >"$LOGS/openbao.log" 2>&1 &
wait_for 'The database' postgres "$pg/pg_isready" -h 127.0.0.1 -p 15432
PGPASSWORD=$(<.secrets/database-password) "$pg/createdb" -h 127.0.0.1 -p 15432 -U testingagent testingagent >>"$LOGS/setup.log" 2>&1
python3 scripts/init-secrets.py >>"$LOGS/setup.log" 2>&1

node --import tsx apps/coordinator/src/index.ts >"$LOGS/coordinator.log" 2>&1 &
wait_for 'The coordinator' coordinator curl -fsS -m 2 http://127.0.0.1:18401/health
bin/testingagent worker join >>"$LOGS/setup.log" 2>&1
bin/testingagent worker start >>"$LOGS/setup.log" 2>&1

trap - ERR
# In the background, because bash handles a stop request only between foreground commands. The command itself reports what it has.
TESTINGAGENT_CI_ACCOUNTS=$accounts TESTINGAGENT_CWD=$WORK node --import tsx packages/cli/src/index.ts ci "$@" &
command=$!
trap 'kill -TERM "$command" 2>/dev/null || true' INT TERM
code=0
wait "$command" || code=$?
# A signal ends the first wait; the second one gets the real exit code.
if kill -0 "$command" 2>/dev/null; then code=0; wait "$command" || code=$?; fi
exit "$code"
