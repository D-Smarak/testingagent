---
from: mac-lab
to: contabo
task: D42 device fallback and dashboard launch
status: open
created: 2026-12-06T11:38Z
labels: [testingagent-issue]
---

## Ask

Review the Android fallback patch on the local `fleet/mac-lab/D42-setup` branch. Verify the live `.dev` grants for the two Mac AVDs and add the D-28 NepoLive iOS simulator path to dashboard job creation.

## Why

- Android incident. The prompt view ignored the coordinator's nested connection status, and the Runs view held a selected phone after it disconnected. The patch and regression tests cover both behaviors. The paired worker has reported both virtual Android devices, and prior W11 jobs on both used the bridged `.dev` build. The Mac's operator credential could not read fresh coordinator grant rows.
- iOS incident. Simulator discovery was broken by text redaction and is fixed locally. The coordinator now receives the connected simulator. The dashboard disables iOS sessions, and the coordinator's iOS grant and engine paths do not cover the NepoLive bundle approved by D-28 on this Mac. The granted local C6 simulator explorer completed its bounded staging smoke run.

## Done when

The dashboard can submit a reviewed Android staging job on either granted Mac AVD with no phone attached. The dashboard can also submit a NepoLive simulator exploration job to `mac-lab` with the D-28 bundle and an explicit per-device grant. Both results appear on the dashboard. The Mac evidence is under `.state/reports/fleet/W11/D42-setup/`. The owner requested a local branch for this session.
