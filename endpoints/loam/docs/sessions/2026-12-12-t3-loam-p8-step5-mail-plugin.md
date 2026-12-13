# 2026-12-12 — Loam phase 8 step 5: first-consumer managed `.loam-plugin` proof with Mail and boundary check (`P8-C1`, `P8-C2`, `#4992`)

- **Branch:** `t3/loam-p8-step5-mail-plugin`
- **Pull request:** [#5058](https://github.com/lushly-dev/afd/pull/5058)
- **Issue:** [#4992](https://github.com/lushly-dev/afd/issues/4992) (Phase 8 epic [#4986](https://github.com/lushly-dev/afd/issues/4986), Loam epic [#1541](https://github.com/lushly-dev/afd/issues/1541))
- **Specification:** [Phase 8 specification](../phases/8-guides/spec.md) (§4.1, §4.2, §5 T6, §6.1 `P8-C1` & `P8-C2`, §9 step 5; D243)

## Summary

Proved local desktop Loam with Mail as its first managed `.loam-plugin` consumer alongside a second independent app-only `.loam-plugin`, with zero changes to Loam core packages (`engine_run.rs` / `apply_clean_env` unchanged):

1. **Mail `#[cfg(feature = "test-doubles")]` clean-env fixture (`endpoints/loam/plugins/mail/engine/src/doubles/config.rs`, `src/main.rs`):**
   - Added `TEST_DOUBLES_FILE = "test-doubles.json"`, `TestDoubleConfig::from_home(&Home)` (no-follow open, regular-file check, 64 KiB cap, `#[serde(deny_unknown_fields)]`, absolute-path check, strict loopback IP literal validation via `TestEndpoints::load`), and `TestDoubleConfig::from_env_or_home`.
   - Environment variables retain full precedence and half-set env vars still fail closed; `<home>/test-doubles.json` is consulted only under `#[cfg(feature = "test-doubles")]` when neither variable is set, and is completely compiled out of default/release builds.
   - Added unit tests covering missing file, valid fixture, env precedence, half-set env refusal, relative paths, unknown fields, non-loopback endpoints, and symlinks.
2. **Managed `.loam-plugin` consumer proof (`endpoints/loam/packages/desktop/test/consumer-mail-plugin.test.ts`, `P8-C1`):**
   - Stages Mail from `endpoints/loam/plugins/mail/` with the runner's built `loam-mail` binary (`--features test-doubles`) and real SHA-256, checks with `pluginCheck`, and packs into `mail.loam-plugin`.
   - Scaffolds an independent second consumer app (`pocket`) via `appNew` with a declared `[[skills]]` entry (`pocket-guide`), builds offline with local Vite, packs with `appPack`, wraps in an app-only `loam-plugin.toml`, checks with `pluginCheck`, and packs into `pocket.loam-plugin`.
   - Installs both archives into a fresh managed-mode `loam-desktop` profile via `loam-desktop plugin install --yes --allow-file-fallback --json` with custom `LOAM_MAIL_*` env vars stripped, proving `apply_clean_env` + `<home>/test-doubles.json`, `/health` proof, and MCP 2026-07-28 mounting.
   - Verifies in one desktop session: seeded mailbox read + confirmed reply send in `mailapp` (agent confirmation refused with `HUMAN_REQUIRED`, scripted SMTP receives 1 message on confirm), `pocket-ping` execution, `loam-inbound` emitting `use-loam` and `pocket/pocket-guide` with valid `dev.afd/digest` (`P8-S3`), and zero secrets/bearers/proof keys in page, store, `site/`, or logs (`T6`).
3. **One-way boundary enforcement (`endpoints/loam/packages/web/test/unit/plugin-boundary.test.ts`, `P8-C2`):**
   - Scans every non-test file under `endpoints/loam/packages/` (including `packages/chrome/specimens/`) and `endpoints/loam/apps/` with a Rust-aware tokenizer for test-only `#[cfg(...)]` items/variants/fields, dynamic discovery of every npm package and Cargo crate (including Rust `_` import spellings) under `endpoints/loam/plugins/`, TOML comment stripping for `Cargo.toml`, and `.dockerignore` exclusion — refusing any plugin import or hard-coded `mailapp` / `loam-mail` / `loam_mail` outside the exact 3 `spec.md` §4.2 error-suggestion lines in `packages/manifest/src/read-plugin.ts`.
4. **Status ledger (`endpoints/loam/docs/STATUS.md`):**
   - Updated Step 5's line and linked `P8-C1` (`L5`) and `P8-C2` (`L8`) verification evidence in the generic-needs ledger.

## Verification

- `cargo fmt --check`, `cargo test --locked --features test-doubles --lib doubles::config::` (7/7), `cargo test --locked --features test-doubles --test serve --test test_doubles` (12/12 + 8/8), `cargo clippy --locked --all-targets -- -D warnings` (default + `test-doubles`), `cargo build --locked --features test-doubles --bin loam-mail`: passed.
- `pnpm -F @lushly-dev/loam-web exec vitest run test/unit/plugin-boundary.test.ts` (`P8-C2`, 2/2): passed.
- `pnpm -F @lushly-dev/loam-desktop exec vitest run --config vitest.desktop.config.ts test/consumer-mail-plugin.test.ts` (`P8-C1`, 4/4 live under `dbus-run-session` + `xvfb-run` + `tauri-driver` against `loam-desktop` & `loam-mail`): passed.
- `pnpm check` (31/31 gates including `boundaries`, `lint`, `typecheck`, `portability`, `doc-lines`, `doc-links`, `tooling-tests`): passed.
- Independent two-model review (`GPT-6.2 Astra high` + `Gemini 4 Neon`): both approved after addressing all blockers (bounded no-follow reads for `endpoints` & `secrets` + write cap + Windows `FILE_ATTRIBUTE_REPARSE_POINT`, `<dataDir>/logs/plugin-mail.stderr.log` + `.1` + install output scanning + Mail/AFD token regexes without printing credentials in assertions, rendered confirmation preview wait, resilient teardown verifying `uninstalled` & `tokenRevoked` and `desktop-state.json` on `PLUGIN_NOT_FOUND`, Rust-aware tokenizer with delimiter-depth and single-`:` tracking, `smol-toml` Cargo manifest discovery + `_` import spellings, and exact §4.2 allow-list).
