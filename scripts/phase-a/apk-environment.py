"""Verify the APK's Flutter dotenv asset without logging any bundled values."""
import pathlib
import sys
import zipfile


def check(apk: str, package: str) -> bool:
    expected = 'assets/flutter_assets/.env'
    with zipfile.ZipFile(apk) as bundle:
        matches = [item for item in bundle.infolist()
                   if item.filename.startswith('assets/flutter_assets/')
                   and pathlib.PurePosixPath(item.filename).name.startswith('.env')]
        return (
            len(matches) == 1
            and matches[0].filename == expected
            and matches[0].file_size <= 256
            and bundle.read(matches[0]) == f'BUNDLE_ID={package}\n'.encode()
        )


if __name__ == '__main__':
    try:
        valid = check(*sys.argv[1:])
    except (OSError, RuntimeError, zipfile.BadZipFile):
        valid = False
    print('Bundled Flutter environment matches the synthetic template' if valid else
          'Bundled Flutter environment failed verification')
    sys.exit(0 if valid else 1)
