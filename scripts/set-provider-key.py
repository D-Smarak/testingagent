#!/usr/bin/env python3
"""Silently prompt for a model provider API key in the local terminal (zero echo, never logged)
and import it into persistent OpenBao via scripts/init-secrets.py.

Usage:
  python3 -B scripts/set-provider-key.py explabs
  python3 -B scripts/set-provider-key.py gemini
  python3 -B scripts/set-provider-key.py openrouter
"""
import getpass
import os
import pathlib
import re
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
SECRETS = ROOT / '.secrets'

SPECS = {
    'explabs': {
        'file': 'explabs.key',
        'label': 'Experiential Labs (xpl_...)',
        'check': lambda k: k.startswith('xpl_') and 20 <= len(k) <= 200 and bool(re.fullmatch(r'[A-Za-z0-9._-]+', k)),
        'hint': 'Expected a single xpl_... API key (no quotes, spaces, or KEY= prefix).',
    },
    'gemini': {
        'file': 'gemini.key',
        'label': 'Google AI Studio (AIza... / AQ....)',
        'check': lambda k: (k.startswith('AIza') or k.startswith('AQ.')) and 30 <= len(k) <= 120 and bool(re.fullmatch(r'[A-Za-z0-9._-]+', k)),
        'hint': 'Expected a single AIza... or AQ.... API key.',
    },
    'openrouter': {
        'file': 'openrouter.key',
        'label': 'OpenRouter (sk-...)',
        'check': lambda k: k.startswith('sk-') and 20 <= len(k) <= 200 and bool(re.fullmatch(r'[A-Za-z0-9._-]+', k)),
        'hint': 'Expected a single sk-... API key.',
    },
    'codemagic': {
        'file': 'codemagic.key',
        'label': 'Codemagic API token (temporary iOS builds)',
        'check': lambda k: 20 <= len(k) <= 120 and bool(re.fullmatch(r'[A-Za-z0-9._-]+', k)),
        'hint': 'Expected a single Codemagic x-auth-token string (no quotes or spaces).',
    },
}


def main():
    provider = sys.argv[1].strip().lower() if len(sys.argv) > 1 else 'explabs'
    if provider not in SPECS:
        raise SystemExit(f'Unsupported provider "{provider}". Choose one of: {", ".join(SPECS)}')
    spec = SPECS[provider]
    key = getpass.getpass(f"Enter {spec['label']} API key (input hidden): ").strip()
    if not key or '\n' in key or '=' in key or not spec['check'](key):
        raise SystemExit(f"Invalid key format. {spec['hint']}")
    SECRETS.mkdir(mode=0o700, exist_ok=True)
    SECRETS.chmod(0o700)
    target = SECRETS / spec['file']
    fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w', encoding='utf-8') as f:
        f.write(key + '\n')
    target.chmod(0o600)
    print(f"Saved key with mode 0600 (value hidden). Importing into OpenBao...")
    subprocess.run([sys.executable, '-B', str(ROOT / 'scripts/init-secrets.py')], cwd=ROOT, check=True)


if __name__ == '__main__':
    main()
