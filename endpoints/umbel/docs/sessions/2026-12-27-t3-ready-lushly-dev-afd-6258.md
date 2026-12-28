# Keep store-certify child out of local state

- Date: 2026-12-27
- Area: phase 6, backends
- Branch: `t3/ready-lushly-dev-afd-6258`

For [#6258](https://github.com/lushly-dev/afd/issues/6258), found by study
[#6238](https://github.com/lushly-dev/afd/issues/6238). `run_certify_child` in
`endpoints/umbel/src/backends/cert.rs` opened the workspace with `Workspace::open`, which ran
`ensure_state()` and created `state/keys/` (with `approval.key` and `confirmation.key`) and
`state/spaces/<space>/cursors/` even though the parent `store-certify` CLI path uses
`Workspace::open_located_without_state_init`.

`run_certify_child` now resolves the workspace root with `std::path::absolute` and opens it via
`Workspace::open_located_without_state_init(&Located { root, found_by: FoundBy::Flag },
&Overrides::default())`, matching `Workspace::open` without invoking `ensure_state()`. No files
created by earlier runs are cleaned up. Note that when `store-certify` runs in `single` mode, the
parent direct-CLI audit journal still writes `state/journal.jsonl`, which still requires
`umbel store move --state --to <backend>` before switching to `deployment.instances = "shared"`.

Extended `store_init_certify_scope_tamper_and_exposure_end_to_end` and
`certify_child_and_cli_teardown_under_softhsm` in `endpoints/umbel/tests/it/certify.rs` to assert
that neither `state/keys/` nor `state/spaces/` is created by `store-init`, `store-certify`, or
`store certify --child`. On 2026-12-28 against `main` (`1809dbc4d037`), both tests failed on
`state/keys/` before the fix and passed after the fix on PostgreSQL 16 + SoftHSM
(`cargo test --locked --no-fail-fast -p umbel --features store-postgres --test it -- certify::`).
