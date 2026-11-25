#!/usr/bin/env python3
"""Exec a long-running TestingAgent helper (e.g. an emulator) as the first OOM victim, then replace this process."""
import os,sys
if len(sys.argv)<2:raise SystemExit(2)
if sys.platform == 'linux':
 try:
  with open('/proc/self/oom_score_adj','w') as f:f.write('1000')
 except OSError:pass
os.execvp(sys.argv[1],sys.argv[1:])
