#!/usr/bin/env python3
"""Deterministic APK content scan for TestingAgent's apk-audit engine.

Reads a local, already identity-verified APK and prints one JSON document. Secret VALUES are never printed:
each hit is reported as rule id, ZIP entry, occurrence count and a 12-hex-character SHA-256 prefix of the value
(enough to deduplicate across builds, not enough to recover the value). Bundled dotenv files are reported by key
NAME only. Usage: apk-scan.py <apk> <spec.json>, where spec = {"hosts": [...], "exclude": [regex, ...]}.
"""
import hashlib
import json
import re
import sys
import zipfile

RULES = [
    # (id, severity, pattern, text_only)
    # A PEM header alone is a parser constant in many libraries; a key needs its base64 body.
    ('private-key', 'P1', rb'-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----\s*(?:[A-Za-z0-9+/=]{40,}\s*){3,}', False),
    ('service-account-key', 'P1', rb'"private_key_id"\s*:\s*"[0-9a-f]{20,}"', False),
    ('aws-access-key', 'P1', rb'\b(?:AKIA|ASIA)[0-9A-Z]{16}\b', False),
    ('stripe-live-secret', 'P1', rb'\b(?:sk|rk)_live_[0-9A-Za-z]{20,}\b', False),
    ('github-token', 'P1', rb'\bgh[pousr]_[A-Za-z0-9]{36,}\b', False),
    ('slack-token', 'P1', rb'\bxox[abprs]-[A-Za-z0-9-]{10,}\b', False),
    ('openrouter-key', 'P1', rb'\bsk-or-v1-[0-9a-f]{40,}\b', False),
    ('stripe-test-secret', 'P2', rb'\bsk_test_[0-9A-Za-z]{20,}\b', False),
    ('jwt', 'P2', rb'\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}', False),
    ('secret-assignment', 'P2', rb'(?i)\b(?:client_secret|secret_key|api_secret|private_key|password)\s*[=:]\s*["\']?[^\s"\'<>]{8,}', True),
    # Google API keys ship in Firebase client configs by design; they are reported for review at P3.
    ('google-api-key', 'P3', rb'\bAIza[0-9A-Za-z_-]{35}\b', False),
    ('google-auth-key', 'P2', rb'\bAQ\.[0-9A-Za-z_-]{40,}', False),
]
TEXT_EXT = re.compile(r'\.(env|json|ya?ml|properties|xml|txt|cfg|conf|ini|js|html|plist)$|(^|/)\.env[^/]*$', re.I)
MEDIA_EXT = re.compile(r'\.(png|jpe?g|webp|gif|mp3|mp4|m4a|aac|wav|ogg|ttf|otf|woff2?|svga|lottie|riv|bmp|ico|tflite|bin\.gz)$', re.I)
MAX_ENTRY = 512 * 1024 * 1024


def scannable(name: str) -> bool:
    if name.endswith('/') or MEDIA_EXT.search(name):
        return False
    if name.startswith('lib/'):
        return name.endswith('/libapp.so')  # Flutter AOT snapshot; other native libraries are third-party SDKs
    return name.startswith(('assets/', 'res/')) or re.match(r'classes\d*\.dex$', name) or name == 'resources.arsc'


def texts(rule: str) -> list:
    """What to look for: `host`, or `host:port` for a rule with a port. The default ports are usually not written."""
    host, _, port = rule.partition(':')
    if port and host in ('localhost', '127.0.0.1'):
        return [f'localhost:{port}', f'127.0.0.1:{port}']
    return [host if port in ('', '80', '443') else rule]


def main(apk: str, spec_file: str):
    spec = json.load(open(spec_file))
    hosts = [h.lower() for h in spec.get('hosts', []) if re.fullmatch(r'[a-z0-9.-]{3,100}(?::[1-9][0-9]{0,4})?', h.lower())]
    exclude = [re.compile(p) for p in spec.get('exclude', [])]
    out = {'entries': 0, 'scanned': 0, 'bytesScanned': 0, 'skipped': [], 'secrets': [], 'hosts': [], 'dotenv': [], 'xml': []}
    secrets = {}
    with zipfile.ZipFile(apk) as bundle:
        for info in bundle.infolist():
            out['entries'] += 1
            name = info.filename
            if name.startswith('res/xml/') and name.endswith('.xml'):
                out['xml'].append(name)
            if re.search(r'(^|/)\.env[^/]*$', name):
                keys = []
                for line in bundle.read(info).decode('utf-8', 'replace').splitlines()[:500]:
                    m = re.match(r'\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]{0,80})\s*=', line)
                    if m:
                        keys.append(m.group(1))
                out['dotenv'].append({'entry': name, 'size': info.file_size, 'keys': keys})
            if not scannable(name) or any(p.search(name) for p in exclude):
                continue
            if info.file_size > MAX_ENTRY:
                out['skipped'].append({'entry': name, 'reason': 'larger than 512 MiB'})
                continue
            data = bundle.read(info)
            out['scanned'] += 1
            out['bytesScanned'] += len(data)
            text = bool(TEXT_EXT.search(name))
            for rule, severity, pattern, text_only in RULES:
                if text_only and not text:
                    continue
                for match in re.finditer(pattern, data):
                    digest = hashlib.sha256(match.group(0)).hexdigest()[:12]
                    key = (rule, name, digest)
                    if key not in secrets:
                        secrets[key] = {'rule': rule, 'severity': severity, 'entry': name, 'valueSha256Prefix': digest, 'count': 0}
                    secrets[key]['count'] += 1
            lower = data.lower()
            for host in hosts:
                count = sum(lower.count(t.encode()) for t in texts(host))
                if count:
                    out['hosts'].append({'host': host, 'entry': name, 'count': count})
    out['secrets'] = sorted(secrets.values(), key=lambda s: (s['severity'], s['rule'], s['entry']))[:500]
    print(json.dumps(out))


if __name__ == '__main__':
    try:
        main(sys.argv[1], sys.argv[2])
    except (OSError, zipfile.BadZipFile, ValueError) as error:
        print(json.dumps({'error': type(error).__name__}))
        sys.exit(2)
