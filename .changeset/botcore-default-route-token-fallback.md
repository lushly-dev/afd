---
"lushly-botcore": patch
---

### Fixed

- **`botcore.host_client.resolve_remote_client` falls back to `~/.config/<name>/<route>.token` for non-owner routes** (lushly-dev/afd#5237). When inline token options and `<PREFIX>_TOKEN` / `<PREFIX>_TOKEN_FILE` are all unset, `resolve_remote_client` (and therefore `create_remote_cli`, `factory-gateway`, and `factory-cell` interactive session calls) now reads `~/.config/<name>/<route>.token` when present, matching `scripts/issue-claim.mjs`. Explicit inline tokens and `<PREFIX>_TOKEN_FILE` overrides still win and fail closed without falling back; the `owner` route (case-insensitively) never reads an on-disk default file, invalid or traversal route segments fail closed with `INVALID_CONFIG` before touching disk, and `scripts/issue-claim.mjs` now excludes `owner` from on-disk default lookup as well.
