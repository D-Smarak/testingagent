#!/usr/bin/env python3
"""Environment safety scan for uploaded APKs (apk-import engine).

Streams assets/flutter_assets/** and lib/*/libapp.so (entries can be hundreds of MB; never read whole) looking for the
environment origin and any forbidden external hosts. Prints one JSON document; matched VALUES are the caller's own
configured strings, nothing else from the APK is echoed. Usage: apk-origin-scan.py <apk> <spec.json> with
spec = {"origin": "https://localhost:8443", "pin": "<optional cert sha256 hex>", "hosts": ["api.example.com", ...]}.
"""
import json
import re
import sys
import zipfile

CHUNK = 4 * 1024 * 1024


def wanted(name: str) -> bool:
    return not name.endswith('/') and (name.startswith('assets/flutter_assets/') or re.fullmatch(r'lib/[^/]+/libapp\.so', name) is not None)


def texts(rule: str) -> list:
    """What to look for: `host`, or `host:port` for a rule with a port. The default ports are usually not written."""
    host, _, port = rule.partition(':')
    if port and host in ('localhost', '127.0.0.1'):
        return [f'localhost:{port}', f'127.0.0.1:{port}']
    return [host if port in ('', '80', '443') else rule]


def scan(apk: str, origin: str, hosts: list, pin: str = '') -> dict:
    needles = {}
    for label, value in [('origin', origin), ('pin', pin)] + [('host:' + h, h) for h in hosts]:
        raws = [t.lower().encode('ascii', 'ignore') for t in (texts(value) if label.startswith('host:') else [value])]
        if any(raws):
            needles[label] = [v for raw in raws for v in (raw, raw.decode().encode('utf-16-le'))]
    found = {k: False for k in needles}
    longest = max((len(v) for vs in needles.values() for v in vs), default=1)
    out = {'entries': 0, 'scanned': 0, 'bytesScanned': 0}
    with zipfile.ZipFile(apk) as bundle:
        for info in bundle.infolist():
            out['entries'] += 1
            if not wanted(info.filename):
                continue
            out['scanned'] += 1
            tail = b''
            with bundle.open(info) as stream:
                while True:
                    block = stream.read(CHUNK)
                    if not block:
                        break
                    out['bytesScanned'] += len(block)
                    window = (tail + block).lower()
                    for label, variants in needles.items():
                        if not found[label] and any(v in window for v in variants):
                            found[label] = True
                    tail = window[-(longest - 1):] if longest > 1 else b''
                    if all(found.values()) and not hosts:
                        break  # forbidden hosts must be checked against the whole bundle, so only stop early without any
    return {'originFound': found.get('origin', False), 'pinFound': found.get('pin', False), 'forbiddenHosts': [h for h in hosts if found.get('host:' + h)], **out}


if __name__ == '__main__':
    try:
        spec = json.load(open(sys.argv[2]))
        hosts = [h.lower() for h in spec.get('hosts', []) if isinstance(h, str) and re.fullmatch(r'[a-z0-9.-]{3,100}(?::[1-9][0-9]{0,4})?', h.lower())]
        print(json.dumps(scan(sys.argv[1], str(spec.get('origin', '')), hosts, str(spec.get('pin', '')))))
    except (OSError, RuntimeError, ValueError, zipfile.BadZipFile) as e:
        print(json.dumps({'error': type(e).__name__}))
        sys.exit(1)
