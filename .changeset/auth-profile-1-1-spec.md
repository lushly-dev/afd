---
"afd-spec": patch
---

The `authorization` profile ([`spec/authorization.md`](./authorization.md)) is now 1.1 ([#3623](https://github.com/lushly-dev/afd/issues/3623)):

- **New capability.** [`registry.json`](./registry.json) adds `mcp.auth.claim-profiles` (M3.2, M3.3, M5 to M7: issuer claim profiles and the scope qualifier) to the profile and takes it out of `outsideContract`.
- **Why now.** Rust (step A2), TypeScript (A3) and Python (A4) each run every case of `authorization.json`, none skipped; C++ marks the capability `na`, since it serves no HTTP.
- **Compatibility.** The addition is additive and every new setting defaults to the 1.0 rule, so a minor version is correct; no 1.0 vector, case or wire field changes.
- **What stays.** The core `VERSION` is unchanged.
