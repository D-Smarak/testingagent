#!/usr/bin/env python3
"""The isolated Bill Bahadur bench (containers bb-review-db and bb-review-web only).

  bench.py restore seeded     puts the data back to the seeded 45 days of trading
  bench.py recover            starts the bench when it is stopped

The bench itself lives in the app's repository (scripts/local.sh). Nothing else on this host is touched.
"""
import json, pathlib, subprocess, sys

ROOT = pathlib.Path(__file__).resolve().parents[3]
config = json.loads((ROOT / '.state/worker-config.json').read_text())
workspace = config.get('workspaceRoots', {}).get('BillBahadur') or sys.exit('Workspace BillBahadur is not configured on this worker')
SCRIPT = pathlib.Path(workspace) / 'bb-review/scripts/local.sh'


def bench(command):
    done = subprocess.run([str(SCRIPT), command], capture_output=True, text=True, timeout=300)
    if done.returncode:
        sys.exit(f'bench {command} failed: {(done.stderr or done.stdout)[-400:]}')


action = sys.argv[1] if len(sys.argv) > 1 else ''
if action == 'restore' and sys.argv[2:] == ['seeded']:
    bench('reset')
    print(json.dumps({'restored': 'seeded'}))
elif action == 'recover':
    bench('start')
    print(json.dumps({'started': ['bb-review-web', 'bb-review-db'], 'crashed': [], 'detail': 'the bench was started again'}))
else:
    sys.exit(__doc__)
