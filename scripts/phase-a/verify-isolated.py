#!/usr/bin/env python3
"""Run the existing suites using disposable loopback services and newly generated fixture credentials."""
import argparse
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
import time
from urllib.error import HTTPError, URLError
from urllib.request import urlopen
from uuid import uuid4


sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from platform_utils import available_memory_bytes, container_engine


def retained(path, names):
    return {name for name in names if name in {"node_modules", "dist", ".secrets", "__pycache__"} or name.startswith(".env")}


def call(args, **options):
    return subprocess.run(args, check=True, text=True, capture_output=True, timeout=40, **options).stdout.strip()


def available_mib():
    return available_memory_bytes() // (1024 ** 2)


def reachable(url):
    try:
        with urlopen(url, timeout=1):
            return True
    except HTTPError:
        return True
    except (OSError, URLError):
        return False


def wait_for(probe):
    for _ in range(90):
        if probe():
            return
        time.sleep(1)
    raise RuntimeError("A disposable dependency did not become reachable")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("report", type=Path)
    parser.add_argument("--unit-only", action="store_true")
    parser.add_argument("--test", action="append", default=[], help="Run a specific integration test file")
    parser.add_argument("--min-memory-mib", type=int, default=4096, help="Host headroom before launching integration services")
    args = parser.parse_args()
    root = Path.cwd()
    engine = container_engine()
    pins = json.loads((root / "infra/images.lock.json").read_text())
    report = args.report.resolve()
    report.parent.mkdir(parents=True, exist_ok=True)
    runtime = {
        "adminToken": secrets.token_hex(32), "databasePassword": secrets.token_hex(24),
        "s3AccessKey": "integration-fixture", "s3SecretKey": secrets.token_hex(24),
        "grafanaPassword": secrets.token_hex(24), "resticPassword": secrets.token_hex(24),
    }
    with TemporaryDirectory(prefix="testingagent-overnight-fixture-") as directory, report.open("x") as log:
        scratch = Path(directory)
        for name in ["apps", "packages", "scripts", "tests", "fixtures", "targets", "skills", "infra"]:
            shutil.copytree(root / name, scratch / name, ignore=retained)
        for name in ["AGENTS.md", "tools.lock.json", "tsconfig.json", "package.json", "Containerfile.job", "compose.yaml"]:
            shutil.copy2(root / name, scratch / name)
        for name in ["node_modules", ".tools"]:
            (scratch / name).symlink_to(root / name)
        (scratch / ".state").mkdir(mode=0o700)
        credentials = scratch / ".secrets"
        credentials.mkdir(mode=0o700)
        (credentials / "runtime.json").write_text(json.dumps(runtime))
        (credentials / "runtime.json").chmod(0o600)
        env = {**os.environ, "TESTINGAGENT_ROOT": str(scratch), "TESTINGAGENT_CONTAINER_ENGINE": engine}
        containers = []
        label = "testingagent-nightverify-" + uuid4().hex[:8]

        def service(component, port, mem, options, command):
            name = label + "-" + component
            image = pins[component]["image"]
            if subprocess.run([engine, "image", "inspect", image], capture_output=True, timeout=15).returncode:
                subprocess.run([engine, "pull", image], check=True, capture_output=True, timeout=300)
            call([engine, "run", "--pull=never", "--rm", "--detach", "--name", name,
                  "--memory", mem, "--publish", f"127.0.0.1::{port}", *options, image, *command])
            containers.append(name)
            bound = call([engine, "port", name, f"{port}/tcp"])
            return name, int(bound.rsplit(":", 1)[1])

        try:
            if args.unit_only:
                unit = sorted(str(p.relative_to(scratch)) for p in (scratch / "tests").glob("*.test.ts"))
                unit += sorted(str(p.relative_to(scratch)) for p in (scratch / "tests/unit").glob("*.test.ts"))
                return subprocess.run(["node_modules/.bin/tsx", "--test", "--test-concurrency=2", *unit],
                                      cwd=scratch, env=env, stdout=log, stderr=subprocess.STDOUT, timeout=300).returncode
            available = available_mib()
            minimum = max(4096, args.min_memory_mib)
            if available < minimum:
                log.write(f"Blocked by host memory: {available} MiB available, {minimum} MiB requested.\n")
                return 2
            pg_env = scratch / "postgres.fixture"
            pg_env.write_text("POSTGRES_USER=testingagent\nPOSTGRES_PASSWORD=" + runtime["databasePassword"] + "\n")
            pg_env.chmod(0o600)
            pg, pg_port = service("postgres", 5432, "256m", ["--env-file", str(pg_env)], [])
            def postgres_ready():
                return subprocess.run([engine, "exec", pg, "pg_isready", "-U", "testingagent", "-d", "postgres"], capture_output=True).returncode == 0
            wait_for(postgres_ready)
            _, s3_port = service("seaweedfs", 8333, "384m", ["--env", "GOMEMLIMIT=240MiB", "--entrypoint", "/usr/bin/weed"],
                                 ["server", "-s3", "-dir=/data", "-ip=127.0.0.1", "-ip.bind=0.0.0.0",
                                  "-master.volumeSizeLimitMB=256", "-volume.max=16"])
            s3 = f"http://127.0.0.1:{s3_port}"
            wait_for(lambda: reachable(s3))
            bao_token = secrets.token_hex(24)
            (credentials / "bao-app-token").write_text(bao_token)
            (credentials / "bao-app-token").chmod(0o600)
            bao_env = scratch / "bao.fixture"
            bao_env.write_text("BAO_DEV_ROOT_TOKEN_ID=" + bao_token + "\n")
            bao_env.chmod(0o600)
            _, bao_port = service("openbao", 8200, "128m", ["--log-driver=none", "--env-file", str(bao_env)],
                                  ["server", "-dev", "-dev-listen-address=0.0.0.0:8200"])
            bao = f"http://127.0.0.1:{bao_port}"
            wait_for(lambda: reachable(bao + "/v1/sys/seal-status"))
            env.update(TESTINGAGENT_TEST_POSTGRES_CONTAINER=pg, TESTINGAGENT_TEST_POSTGRES_PORT=str(pg_port), S3_ENDPOINT=s3, BAO_ADDR=bao)
            log.write("Mode: fresh isolated PostgreSQL, SeaweedFS, OpenBao. Active TestingAgent services kept intact.\n")
            log.flush()
            for test in args.test:
                if not re.fullmatch(r"tests/integration/[a-z0-9-]+\.test\.ts", test) or not (scratch / test).is_file():
                    raise ValueError("Expected a local integration test file")
            suite = ["node_modules/.bin/tsx", "--test", "--test-concurrency=1", *args.test] if args.test else ["npm", "run", "test:integration"]
            return subprocess.run(suite, cwd=scratch, env=env, stdout=log, stderr=subprocess.STDOUT, timeout=1800).returncode
        finally:
            for name in reversed(containers):
                subprocess.run([engine, "stop", "--time", "2", name], check=False, capture_output=True, timeout=20)


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (RuntimeError, subprocess.SubprocessError, ValueError) as error:
        # Command arguments and dependency initialization output can contain credentials.
        raise SystemExit(type(error).__name__ + ": disposable verification setup did not complete") from None
