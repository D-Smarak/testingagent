#!/usr/bin/env python3
"""Build and record the restricted job image for the selected local engine."""
import hashlib
import json
import subprocess

from platform_utils import ROOT, build_network, container_engine

engine = container_engine()
recipe = ROOT / 'Containerfile.job'
source = hashlib.sha256(recipe.read_bytes()).hexdigest()
name = 'localhost/testingagent-job:0.1.0'
manifest = ROOT / '.state/job-image.json'
prior = json.loads(manifest.read_text()) if manifest.exists() else {}
exists = prior.get('engine') == engine and prior.get('sourceSha256') == source and subprocess.run(
    [engine, 'image', 'inspect', prior.get('image', 'missing')], capture_output=True, timeout=15,
).returncode == 0
if not exists:
    options = ['--memory=512m'] if engine == 'podman' else []
    if build_network():
        options.append('--network=' + build_network())
    subprocess.run([engine, 'build', *options, '-t', name, '-f', recipe.name, '.'], cwd=ROOT, check=True, timeout=900)
    image = subprocess.check_output([engine, 'image', 'inspect', '--format', '{{.Id}}', name], text=True, timeout=15).strip()
    manifest.parent.mkdir(parents=True, exist_ok=True)
    stage = manifest.with_suffix('.tmp')
    stage.write_text(json.dumps({'image': image, 'engine': engine, 'sourceSha256': source}, indent=2) + '\n')
    stage.replace(manifest)
print('Restricted job image ready')
