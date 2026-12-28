# Workspace doctor matches startup checks and tightens plugin URLs

- Date: 2026-12-27
- Area: workspace, doctor
- Branch: `t3/ready-lushly-dev-afd-6257`

For [#6257](https://github.com/lushly-dev/afd/issues/6257), found by study
[#6238](https://github.com/lushly-dev/afd/issues/6238).

Two faults were reproduced first with failing tests on `main` (`1809dbc4d037`):

1. `ConfigFile::validate_rest` did not run `check_collection_roots`,
   `backends::check_store_held_roots`, or `call_limits`, and
   `doctor::inspect_with` converted `into_config` errors into `None` via `.ok()`.
   A workspace with an overlapping store-held collection root, symlink-overlapping
   roots within one space, or out-of-range `call_limits` was refused at open
   with `WORKSPACE_CONFIG_INVALID` while `umbel workspace doctor` reported it
   healthy and skipped backend and `person.local` checks. `validate_rest` now
   calls `check_collection_roots`, `check_store_held_roots`, and `call_limits`
   directly, and `doctor::inspect_with` surfaces any remaining `into_config`
   failure under `config.parse` when no other configuration check
   (`config.parse`, `config.keys`, `spaces.valid`, `http.config`,
   `plugins.config`) already failed. As an intentional consequence of running
   startup's `check_collection_roots` directly, a symbolic link that takes a
   collection root outside the workspace is now reported by both `config.parse`
   and `collections.roots` (with `into_result` leading with `config.parse`).
2. `check_url` in `src/workspace/plugins_config.rs` discarded trailing garbage
   after `]` in bracketed IPv6 authorities, never validated the bracketed host
   as an `Ipv6Addr`, allowed `:` inside non-bracketed hosts, and accepted port
   `0` (and `+`-prefixed ports). It now validates bracketed hosts with
   `Ipv6Addr`, requires `tail` to be empty or `:port`, disallows `:` in
   non-bracketed hosts, and requires an ASCII numeric port from `1` to `65535`.

Verified with `cargo test --locked -p umbel --lib -- workspace::plugins_config::tests:: doctor::tests::`,
`cargo test --locked -p umbel --test it -- doctor:: config_v3:: config_v9:: doctor_stores:: doctor_auth::`,
and the local Umbel verification gates.
