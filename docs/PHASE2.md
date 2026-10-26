# Phase 2 — gated on MVP review
Remote coordinator and outbound companion workers; trusted TLS and revocation; remote Android hosts/emulators;
actual Docker Engine compatibility; data/secret/evidence migration; production deployment and rollback policy;
off-site backup and key custody; independent monitoring failure domain; measured routing/prompt improvements.
No Phase 2 changes are authorized by the Phase 1 goal.

## Measurements and issues discovered in the MVP

- Maintain free-only price caps unless the user explicitly enables paid model use again. Free vision capacity can be rate limited; never fall back to priced models silently.
- A USB transport reconnect on the Vivo V2058 left it absent from the existing shared ADB server until the user replugged the cable. A dedicated remote Android host should own its ADB server so its recovery can restart that server without affecting other work.
- Pi native MCP sessions need an explicit session_shutdown event before disposal; otherwise a server child can hold the worker alive. Preserve the process supervisor and lifecycle checks when changing SDK versions.
- Free reasoning models may consume their output budget before returning a plain JSON verdict. Use forced structured verdict tools and validate the returned decision. Missing output never counts as acceptance.
- The initial Debian Node image produced 62 high/critical Trivy package records. Updating npm in the restricted job image removed four; 58 OS-package records remain. Review unique CVEs, exploitability in the deployment and base-image options before production use. Do not equate scanner exercise success with a vulnerability-free image.
- Same-laptop restic validation proves a restore path, not independence from laptop/disk failure. Plan off-site storage and key recovery separately.
- Verified branch-policy fixes must remain distinguishable from incidents resolved on a live target.
- Evaluate test/build-image capability selection for non-Node projects, dependency caching and network policy. MVP pilots use the pinned Node/JDK/Python toolchain and controlled Android build script.
