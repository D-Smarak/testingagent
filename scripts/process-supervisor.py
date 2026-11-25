#!/usr/bin/env python3
"""Bound a job process group to the lifetime of its owning worker."""
import os,sys,signal,subprocess,time
owner=os.getppid();stopping=False
if len(sys.argv)<2:raise SystemExit(2)
def stop(*_):
 global stopping
 stopping=True
signal.signal(signal.SIGTERM,stop);signal.signal(signal.SIGINT,stop)
# Job processes are the kernel's first OOM victims (inherited by children), never the owner's desktop or browser.
# Raising one's own oom_score_adj needs no privilege; hosts without the knob (macOS) simply skip it.
if sys.platform == 'linux':
 try:
  with open('/proc/self/oom_score_adj','w') as f:f.write('1000')
 except OSError:pass
child=subprocess.Popen(sys.argv[1:],start_new_session=True)
while child.poll() is None:
 if os.getppid()!=owner:stopping=True
 if stopping:
  try:os.killpg(child.pid,signal.SIGTERM)
  except ProcessLookupError:pass
  try:child.wait(timeout=1.5)
  except subprocess.TimeoutExpired:
   try:os.killpg(child.pid,signal.SIGKILL)
   except ProcessLookupError:pass
  break
 time.sleep(.1)
code=child.wait();raise SystemExit(code if code>=0 else 128-code)
