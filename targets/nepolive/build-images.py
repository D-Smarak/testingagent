#!/usr/bin/env python3
"""Build each distinct NepoLive image once with the selected local engine and tag it with every name compose expects.
Reads the resolved compose config on stdin. Build args are passed to the local engine and never printed."""
import json, subprocess, sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
from platform_utils import container_engine

ENGINE = container_engine()
config = json.load(sys.stdin)
project = sys.argv[1]
only = set(sys.argv[2:])  # optional service names: build only their images
unknown = only - set(config['services'])
if unknown:
    sys.exit('unknown services: ' + ', '.join(sorted(unknown)))
groups = {}
for name, svc in config['services'].items():
    build = svc.get('build')
    if not build or (only and name not in only):
        continue
    key = (build['context'], build.get('dockerfile', 'Dockerfile'), json.dumps(build.get('args') or {}, sort_keys=True), build.get('target'))
    tag = svc.get('image') or f'{project}-{name}'
    groups.setdefault(key, []).append(tag)
for (context, dockerfile, args, target), tags in groups.items():
    cmd = [ENGINE, 'build', '--file', dockerfile if dockerfile.startswith('/') else f'{context}/{dockerfile}']
    for k, v in json.loads(args).items():
        if v is not None:
            cmd += ['--build-arg', f'{k}={v}']
    if target:
        cmd += ['--target', target]
    for t in tags:
        cmd += ['--tag', t]
    print(f'building {context.split("/")[-1]} -> {", ".join(tags)}', flush=True)
    r = subprocess.run(cmd + [context], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
    if r.returncode:
        print(r.stderr[-1500:], file=sys.stderr)
        sys.exit(r.returncode)
print('all images built', flush=True)
