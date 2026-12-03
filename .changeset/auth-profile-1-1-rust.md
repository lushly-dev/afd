---
"afd-rust": minor
---

### Changed

- **The `authorization` profile is 1.1** ([#3623](https://github.com/lushly-dev/afd/issues/3623)): it gains the capability `mcp.auth.claim-profiles`. `RUST_SUPPORTED_PROFILES` lists `("authorization", "1.1")`, so an auth-configured server advertises `authorization` at 1.1 in `_meta["dev.afd/contract"]`.
