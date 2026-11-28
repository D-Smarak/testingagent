"""Export only committed, non-secret inputs to a new TestingAgent build directory."""
import pathlib
import re
import subprocess
import sys
import tarfile


def allowed(relative: str) -> bool:
    parts = pathlib.PurePosixPath(relative).parts
    excluded = {'.git', '.secrets', '.gradle', '.dart_tool', '.fvm', 'build',
                'key.properties', 'keystore.properties', 'local.properties',
                'google-services.json', 'GoogleService-Info.plist'}
    sensitive_extensions = {'.pem', '.key', '.jks', '.keystore', '.p12', '.p8', '.pfx'}
    return (
        all(part not in excluded and not part.startswith('.env') for part in parts)
        and pathlib.PurePosixPath(relative).suffix.lower() not in sensitive_extensions
    )


PACKAGE = re.compile(r'^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$')


def stage(repo: str, target: str, package: str, platform: str = 'android') -> str:
    pattern = PACKAGE if platform == 'android' else re.compile(r'^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$')
    if platform not in ('android', 'ios') or not pattern.fullmatch(package):
        raise ValueError('Invalid mobile bundle identifier')
    if not hasattr(tarfile, 'data_filter'):
        # The export below relies on tarfile's 'data' filter to refuse links and paths that leave the target.
        raise RuntimeError(f'stage-flutter.py needs Python 3.12 or newer (or a 3.9-3.11 security release that has tarfile.data_filter) for safe extraction; this is {sys.version.split()[0]}. '
                           'Put a newer python3 first on PATH.')
    git = ['git', '-C', repo]
    revision = subprocess.check_output([*git, 'rev-parse', 'HEAD'], text=True).strip()
    records = subprocess.check_output([*git, 'ls-tree', '-r', '-z', revision]).split(b'\0')
    inputs = []
    for record in filter(None, records):
        metadata, name = record.split(b'\t', 1)
        relative = name.decode('utf-8')
        if metadata.startswith((b'100644 blob ', b'100755 blob ')) and allowed(relative):
            inputs.append(relative)
    if 'pubspec.yaml' not in inputs:
        raise ValueError('No committed Flutter project')
    with subprocess.Popen([*git, 'archive', '--format=tar', revision, '--', *inputs],
                          stdout=subprocess.PIPE) as archive:
        with tarfile.open(fileobj=archive.stdout, mode='r|') as bundle:
            bundle.extractall(target, filter='data')
        if archive.wait():
            raise RuntimeError('Git export failed')
    pathlib.Path(target, '.env').write_text(f'BUNDLE_ID={package}\n', encoding='utf-8')
    return revision


if __name__ == '__main__':
    print(stage(*sys.argv[1:]))
