"""Host capabilities shared by local TestingAgent scripts."""
import functools
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def worker_config():
    try:
        return (json.loads((ROOT / '.state/worker-config.json').read_text()))
    except FileNotFoundError:
        return {}


def container_engine():
    engine = os.environ.get('TESTINGAGENT_CONTAINER_ENGINE') or worker_config().get('containerEngine') or 'podman'
    if engine not in ('podman', 'docker'):
        raise ValueError('Container engine must be podman or docker')
    return engine


def command_output(command):
    try:
        return subprocess.check_output(command, text=True, stderr=subprocess.DEVNULL, timeout=8).strip()
    except (OSError, subprocess.SubprocessError):
        return ''


def available_memory_bytes():
    if sys.platform == 'linux':
        try:
            match = re.search(r'^MemAvailable:\s+(\d+) kB', Path('/proc/meminfo').read_text(), re.M)
            if match:
                return int(match[1]) * 1024
        except OSError:
            pass
    if sys.platform == 'darwin':
        report = command_output(['/usr/bin/vm_stat'])
        header = re.search(r'page size of (\d+) bytes', report)
        page_size = header[1] if header else command_output(['/usr/sbin/sysctl', '-n', 'hw.pagesize'])
        counts = dict(re.findall(r'^Pages (free|inactive|speculative|purgeable):\s*(\d+)\.$', report, re.M))
        if page_size.isdigit() and len(counts) == 4:
            return int(page_size) * sum(map(int, counts.values()))
    try:
        return max(0, os.sysconf('SC_AVPHYS_PAGES') * os.sysconf('SC_PAGE_SIZE'))
    except (ValueError, OSError, AttributeError):
        return 0


@functools.lru_cache
def selinux_enforcing():
    if sys.platform != 'linux':
        return False
    try:
        return Path('/sys/fs/selinux/enforce').read_text().strip() == '1'
    except OSError:
        return False


def volume(host, target, mode='ro', shared=True):
    label = (',z' if shared else ',Z') if selinux_enforcing() else ''
    return f'{host}:{target}:{mode}{label}'


def bind_mount_user(engine=None):
    """uid:gid for a capability-free container that uses the owner's private bind mounts, or None.

    Rootless Podman and rootless Docker map container root to the owner. With a rootful Docker daemon on Linux,
    root without CAP_DAC_OVERRIDE can neither read the 0600 .secrets files nor write to .state.
    """
    if sys.platform != 'linux' or (engine or container_engine()) != 'docker':
        return None
    options = command_output(['docker', 'info', '--format', '{{json .SecurityOptions}}'])
    if not options.strip():
        raise RuntimeError('Docker did not answer, so it is not known whether its daemon runs as root')
    if 'rootless' in options:
        return None
    return f'{os.getuid()}:{os.getgid()}'


def build_network():
    """Network for image builds: TESTINGAGENT_BUILD_NETWORK=host on a host whose bridge containers have no outbound route."""
    network = os.environ.get('TESTINGAGENT_BUILD_NETWORK') or None
    if network not in (None, 'default', 'host'):
        raise ValueError('Build network must be default or host')
    return network


def podman_socket():
    if sys.platform == 'darwin':
        machine = os.environ.get('TESTINGAGENT_PODMAN_MACHINE')
        args = ['podman', 'machine', 'inspect', '--format', '{{.ConnectionInfo.PodmanSocket.Path}}']
        socket = command_output([*args, machine] if machine else args)
        return socket if socket.startswith('/') else None
    if sys.platform == 'linux':
        runtime = Path(os.environ.get('XDG_RUNTIME_DIR') or f'/run/user/{os.getuid()}')
        return str(runtime / 'podman/podman.sock')
    return None


def compose_env(engine=None):
    env = os.environ.copy()
    if (engine or container_engine()) == 'podman' and not env.get('DOCKER_HOST'):
        socket = podman_socket()
        if socket:
            env['DOCKER_HOST'] = 'unix://' + socket
    return env


@functools.lru_cache
def compose_command(engine=None):
    engine = engine or container_engine()
    if command_output([engine, 'compose', 'version']):
        return [engine, 'compose']
    if shutil.which('docker-compose'):
        if engine == 'podman' and not compose_env(engine).get('DOCKER_HOST'):
            raise RuntimeError('Podman socket unavailable for docker-compose')
        return ['docker-compose']
    raise RuntimeError(f'No Compose CLI available for {engine}')


def android_sdk():
    configured = os.environ.get('ANDROID_HOME') or os.environ.get('ANDROID_SDK_ROOT') or worker_config().get('androidSdk')
    if configured:
        return Path(configured).expanduser()
    home = Path.home()
    linux = [home / '.cache/android-sdk', home / 'Android/Sdk']
    mac = home / 'Library/Android/sdk'
    candidates = [mac, *linux] if sys.platform == 'darwin' else [*linux, mac]
    return next((p for p in candidates if p.exists()), candidates[0])


def resolve_java_home(include_managed=True):
    candidates = [worker_config().get('javaHome'), os.environ.get('JAVA_HOME')]
    if include_managed:
        candidates += [ROOT / '.tools/jdk17', ROOT / '.tools/jdk17/Contents/Home']
    if sys.platform == 'darwin':
        candidates += [command_output(['/usr/libexec/java_home', '-F', '-v', '17'])]
        if os.environ.get('HOMEBREW_PREFIX'):
            candidates += [Path(os.environ['HOMEBREW_PREFIX']) / 'opt/openjdk@17/libexec/openjdk.jdk/Contents/Home']
    java = shutil.which('java')
    if java and not (sys.platform == 'darwin' and Path(java).resolve() == Path('/usr/bin/java')):
        candidates.append(Path(java).resolve().parent.parent)
    return next((ROOT / p for p in candidates if p and os.access(ROOT / p / 'bin/java', os.X_OK)), None)


if __name__ == '__main__':
    action = sys.argv[1] if len(sys.argv) > 1 else ''
    if action == 'engine':
        print(container_engine())
    elif action == 'selinux-label':
        print(',z' if selinux_enforcing() else '')
    elif action == 'compose':
        args = [*compose_command(), *sys.argv[2:]]
        os.execvpe(args[0], args, compose_env())
    else:
        raise SystemExit('Expected engine, selinux-label or compose')
