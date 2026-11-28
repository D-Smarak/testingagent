# mac-lab changelog

Append-only. One entry per change to this machine (PROTOCOL.md §3). Times are UTC.

## 2026-11-28T16:05Z · M0.1 · ADB server started by discovery
- **What:** `adb devices -l` started the per-user ADB server (loopback `tcp:5037`).
- **Why:** AGENT.md §6 discovery command; not a configuration change.
- **Blast radius:** this user only; loopback listener.
- **Rollback:** `"$ANDROID_HOME"/platform-tools/adb kill-server`
- **Result:** server running; no devices listed. No other change made in M0.1.
