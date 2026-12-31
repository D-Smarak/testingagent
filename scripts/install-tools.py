#!/usr/bin/env python3
"""Install checksum-pinned tools for the host, or link explicitly preferred system tools."""
import argparse
import bz2
import concurrent.futures
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
import zipfile

from platform_utils import ROOT, resolve_java_home

TOOLS = ROOT / '.tools'
BIN = TOOLS / 'bin'
STATE = ROOT / '.state'
EXTRA = {'passbolt': ('go-passbolt-cli',), 'age': ('age-keygen',), 'uv': ('uvx',)}
ARCH = {'x86_64': 'x64', 'amd64': 'x64', 'aarch64': 'arm64', 'arm64': 'arm64'}


def system_tool(name):
    search = os.pathsep.join(p for p in os.get_exec_path() if p and not os.path.realpath(p).startswith(str(TOOLS) + os.sep))
    aliases = EXTRA['passbolt'] if name == 'passbolt' else ()
    for candidate in (name, *aliases):
        executable = shutil.which(candidate, path=search)
        if executable and not os.path.realpath(executable).startswith(str(TOOLS) + os.sep):
            return os.path.realpath(executable)
    return None


def link(name, target):
    dest = TOOLS / 'jdk17' if name == 'jdk17' else BIN / name
    if dest.is_dir() and not dest.is_symlink():
        # Preserve a pre-platform managed JDK for rollback.
        previous = Path(tempfile.mkdtemp(prefix='jdk17-previous-', dir=TOOLS))
        dest.rename(previous / name)
    stage = dest.with_name(dest.name + '.installing')
    stage.unlink(missing_ok=True)
    stage.symlink_to(target)
    stage.replace(dest)
    return str(dest)


def from_system(name):
    if name != 'jdk17':
        return system_tool(name)
    java = resolve_java_home(include_managed=False)
    if java and not java.resolve().is_relative_to(TOOLS):
        probe = subprocess.run([java / 'bin/java', '-version'], capture_output=True, text=True, timeout=8)
        if probe.returncode == 0 and re.search(r'version "17[."]', probe.stderr):
            return java.resolve()
    return None


def install(item, prefer_system, key):
    name, pin = item
    try:
        native = from_system(name) if prefer_system or pin.get('systemOnly') else None
        if native:
            for extra in EXTRA.get(name, ()):
                auxiliary = system_tool(extra)
                if auxiliary:
                    link(extra, auxiliary)
            return name, {'status': 'system', 'executable': link(name, native)}
        if pin.get('systemOnly'):
            return name, {'status': 'unavailable', 'reason': 'No published archive for this platform. Install the system package if needed.'}
        digest = pin['sha256']
        dest = TOOLS / 'native' / key / name / digest
        if not dest.exists():
            dest.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=dest.parent) as stage:
                scratch = Path(stage)
                archive = scratch / pin['url'].rsplit('/', 1)[-1]
                request = urllib.request.Request(pin['url'], headers={'User-Agent': 'TestingAgent-bootstrap'})
                with urllib.request.urlopen(request, timeout=120) as response, archive.open('wb') as output:
                    shutil.copyfileobj(response, output)
                with archive.open('rb') as source:
                    if hashlib.file_digest(source, 'sha256').hexdigest() != digest:
                        raise RuntimeError('Pinned archive checksum mismatch')
                content = scratch / 'content'
                content.mkdir()
                if archive.name.endswith('.tar.gz'):
                    with tarfile.open(archive) as bundle:
                        bundle.extractall(content, filter='data')
                elif archive.name.endswith('.zip'):
                    with zipfile.ZipFile(archive) as bundle:
                        bundle.extractall(content)
                elif archive.name.endswith('.bz2'):
                    (content / name).write_bytes(bz2.decompress(archive.read_bytes()))
                else:
                    archive.rename(content / name)
                content.rename(dest)
        if name == 'jdk17':
            home = next(p.parent.parent for p in dest.rglob('bin/java') if p.is_file())
            executable = link(name, home)
        else:
            wanted = (name, *EXTRA.get(name, ()))
            found = {tool: next((p for p in dest.rglob(tool) if p.is_file()), None) for tool in wanted}
            main = found[name] or (found['go-passbolt-cli'] if name == 'passbolt' else None)
            if not main:
                raise RuntimeError('Executable not found after extraction')
            if name == 'maestro':
                for file in dest.rglob('*'):
                    if file.is_file() and (file.parent.name == 'bin' or file.suffix == '.sh'):
                        file.chmod(0o755)
            for tool, file in found.items():
                if file and tool != name:
                    file.chmod(0o755)
                    link(tool, file)
            main.chmod(0o755)
            executable = link(name, main)
        return name, {'status': 'installed', 'version': pin['version'], 'sha256': digest, 'executable': executable}
    except Exception as error:
        return name, {'status': 'failed', 'error': str(error)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--prefer-system', action='store_true')
    parser.add_argument('--only', nargs='+', metavar='TOOL', help='Install just these tools (e.g. a web-only host without mobile tools)')
    args = parser.parse_args()
    prefer_system = args.prefer_system or os.environ.get('TESTINGAGENT_USE_SYSTEM_TOOLS') == '1'
    key = f'{sys.platform}-{ARCH.get(platform.machine().lower(), platform.machine())}'
    lock = json.loads((ROOT / 'infra/native-tools.lock.json').read_text())
    if key not in lock:
        raise SystemExit(f'No tool lock for {key}')
    selected = lock[key]
    if args.only:
        unknown = sorted(set(args.only) - set(selected))
        if unknown:
            raise SystemExit('Unknown tool: ' + ', '.join(unknown))
        selected = {name: selected[name] for name in args.only}
    for directory in (BIN, STATE):
        directory.mkdir(parents=True, exist_ok=True)
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        records = dict(pool.map(lambda item: install(item, prefer_system, key), selected.items()))
    (STATE / 'native-tools.json').write_text(json.dumps(records, indent=2) + '\n')
    for name, result in records.items():
        print(name, result['status'])
    if any(record['status'] == 'failed' for record in records.values()):
        raise SystemExit('One or more managed tools failed; see .state/native-tools.json')


if __name__ == '__main__':
    main()
