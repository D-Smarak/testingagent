# contabo status

Owned by the `contabo` agent; nobody else edits this file. Keep it ≤ 60 lines (PROTOCOL.md §3).

- **Updated:** 2026-11-29 12:50 UTC (eleventh `contabo` session)
- **Role:** lead of the fleet (D-23). Subagents allowed (D-25). `fedora-lab` has no fleet role.
- **Release tag deployed:** none. Runtime checkout: `master` `167df80` (coordinator and worker together).
- **Now:** the control plane runs on this host and **`ta-api` is served on the tailnet**: `https://contabo.tail27ad8b.ts.net` → loopback port 18401, tailnet only, no Funnel. Not yet proven from another node (asked of `mac-lab`). Podman 4.9.3, user `ta-svc` under the 8 CPU / 20 GiB ceiling, six containers on loopback, C4 units active, local worker paired, daily backup with restore check.
- **W10 (D-31):** checkpoint 1 built with 11 subagents and merged on the branch: X0 (explore.ts split, adb behind one driver, 8 false-signal fixes), X1 (gym, stats, league, Flutter fixture with 36 sealed plants), X2–X6, X7 at Tier S (all five ranking levels **rejected** as defaults on the gym), X8.1 packets. 568 of 569 unit tests (1 macOS skip), arch guard, build pass. **Nothing has run on the fixture or a device; G10-code not reached.** Scorecard: `docs/fleet/W10_SCORECARD.md`. Device run asked of `mac-lab`: handoff `20261129-1246`.
- **Owner decisions this session:** D-31 W10 exploration intelligence adopted, run with subagents in one go; OD-11 to OD-15 (plan P-1 to P-5) open with safe defaults. Earlier today: D-26 to D-30.
- **Waiting for the owner:**
  1. Merge PR #30 (decisions D-26 to D-29, handoff answers, the Mac's instructions).
  2. For Claude Haiku as `verification` and `explorer` model (D-29), in your own terminal on this host: the AppArmor profile for `bwrap` (the permission check refused it to the agent); the Claude sign-in file for `ta-svc` from `claude setup-token`; the OpenRouter key with `scripts/set-provider-key.py openrouter` (optional: `gemini`, `explabs`). Then tell the agent: it runs the admission probe, replaces the stale default role models and sets the two roles. DeepSeek is skipped (D-29).
  3. Pair the Mac worker (README.md §4) when `mac-lab` has passed M4.1.
  4. Yes or no: a pinned older Compose in `ta-svc`'s home, to stop the container recreation on every restart. Recommended: yes.
- **Open PRs:** "W10 checkpoint 1" (`fleet/contabo/W10-exploration-intelligence`, left for the owner to merge: large, and its Dart changes have never been compiled); #31, #32 (C1, C3 drafts; their migrations 0012/0013 must be renumbered after W10's 0012–0015); #29 (fedora-lab relay). #30 merged this session.
- **Next for this site:**
  0. W10: score the `mac-lab` packet bundle into the scorecard; register `targets/ta-bench-mobile/project.json` after the runtime moves to the W10 commit; integration suite on a host with an isolated DB (S1); then X7 fixture cycles, realism in the loop, plain-agent arm (I4).
  1. Confirm the Mac's join in `worker status --fleet`; write the tailnet proof here when `mac-lab` reports it.
  2. F1.2: take the result of scan run 4 from `mac-lab`. Run 3: five expected ports open, 400 ports unverified.
  3. Lead tasks, in order: C3, C1 (W2), then F2.1 (first release tag; all checks passed on `167df80` on the Fedora workstation).
  4. K3.1 (`qa-clone`): needs the staging commits cloned locally (D-17). Then K3.2, F3.1 (set `hostSite` for routing), K3.3.
  5. ENHANCEMENTS.md rows 8, 11 and 16; rows 9, 10, 12 with `mac-lab` once a phone run is possible.
- **Not proven:** the C4 units across a reboot (a reboot stops staging; needs a maintenance window); the crash classifier (#20) and the C6 Android changes on a device; the TLA+ lease spec (not model-checked).
- **Known defect (infra/linux/README.md):** every `up` recreates all containers on Podman 4.9.3 (about 2 minutes with an image rebuild, 40 s without; volumes kept).
- **Staging baseline (use for every later check):** 6 URLs, 30 requests each, 0 non-2xx, medians 42–50 ms, p95 74–203 ms. Script: `infra/fleet/contabo/staging-baseline.sh`.
- **Last verified:** 2026-11-29 07:10 UTC, after the upgrade and `tailscale serve`: 180 requests, 0 non-2xx, medians 50–72 ms, p95 89–220 ms; staging containers and service start times unchanged.
- **GCP region (D-14):** `asia-south1`. **Tailnet:** `contabo.tail27ad8b.ts.net`, no tag, serve on 443.
- **Open handoffs sent:** to `mac-lab`: `20261129-0711-…-wrap-up-join.md` (update, tailnet proof, M4.1 and join, scan run 4, device proofs) and the older `20261128-2002-…`.
- **Handoffs to this site:** all answered (`…0651`, `…2130`, and as lead `…1850`, `…1910`, `…2035`).
