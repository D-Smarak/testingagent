"""Export only committed, non-secret files of a repository to a new private directory (read-only use of the source)."""
import pathlib
import subprocess
import sys
import tarfile

EXCLUDED = {'.git', '.secrets', '.gradle', '.dart_tool', '.fvm', 'build', 'node_modules', '.venv', 'venv', '__pycache__',
            'key.properties', 'keystore.properties', 'local.properties', 'google-services.json', 'GoogleService-Info.plist'}
SENSITIVE = {'.pem', '.key', '.jks', '.keystore', '.p12', '.p8', '.pfx'}


def allowed(relative: str) -> bool:
    parts = pathlib.PurePosixPath(relative).parts
    return all(p not in EXCLUDED and not p.startswith('.env') for p in parts) and pathlib.PurePosixPath(relative).suffix.lower() not in SENSITIVE


def stage(repo: str, target: str) -> str:
    git = ['git', '-C', repo]
    revision = subprocess.check_output([*git, 'rev-parse', 'HEAD'], text=True).strip()
    records = subprocess.check_output([*git, 'ls-tree', '-r', '-z', revision]).split(b'\0')
    inputs = []
    for record in filter(None, records):
        metadata, name = record.split(b'\t', 1)
        relative = name.decode('utf-8')
        if metadata.startswith((b'100644 blob ', b'100755 blob ')) and allowed(relative):
            inputs.append(relative)
    if not inputs:
        raise ValueError('No committed files')
    for i in range(0, len(inputs), 2000):
        with subprocess.Popen([*git, 'archive', '--format=tar', revision, '--', *inputs[i:i + 2000]], stdout=subprocess.PIPE) as archive:
            with tarfile.open(fileobj=archive.stdout, mode='r|') as bundle:
                bundle.extractall(target, filter='data')
            if archive.wait():
                raise RuntimeError('Git export failed')
    return revision


if __name__ == '__main__':
    print(stage(*sys.argv[1:]))
