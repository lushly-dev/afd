# Umbel bug sweep: changeNote gating, revision CAS, and PostgreSQL teardown

- Date: 2026-12-02
- Area: phase 6, backends
- Branch: `t3/umbel-bug-sweep-store-certify`
- Issues: [#3813](https://github.com/lushly-dev/afd/issues/3813),
  [#3776](https://github.com/lushly-dev/afd/issues/3776),
  [#3846](https://github.com/lushly-dev/afd/issues/3846),
  [#3767](https://github.com/lushly-dev/afd/issues/3767);
  checked [#1175](https://github.com/lushly-dev/afd/issues/1175) (left open)

Addressed the Umbel bug sweep:

- **`components-pattern-open` `changeNote` minimum-basis gating (`#3813`).** Updated
  `build_implementation` in `plugins/components/src/pattern_open.rs` and Amendment A31.6 in
  `docs/plugins/components/spec.md` so copy `changeNote` prose is emitted and scanned into
  `own_flags` only when `serves_authored` is `true`; when `minimum_basis > authored` and a copy
  carries `changeNote`, it is omitted and counted in `omitted` (`reason: "minimum-basis"`). Added
  `pattern_open_withholds_copy_change_note_under_minimum_basis_above_authored` in
  `plugins/components/tests/it/pattern_commands.rs`.
- **Revision-based compare-and-set (`#3776`).** Added `Expect::Rev(Rev)` to `umbel-store`,
  implemented it atomically across `umbel-store-embedded` and `umbel-store-postgres` (documents,
  deletes, records, and declared lane records, preserving `Conflict { current: None }` for
  unreadable declared records), rejected `Expect::Rev` explicitly in `content_replace` (covered in
  `tests/it/store_grants.rs`), and added dedicated conformance cases in `documents`, `records`, and
  `lane` (advancing space suite counts to 30 groups / 215 cases and full suite counts to 38 groups /
  249 cases so pre-`#3776` certificates no longer satisfy `suite_matches`). Updated `knowledge`
  proposal apply (`plugins/knowledge/src/proposal/apply.rs`, keeping `Expect::Hash` for file-backed
  collections and checking revision mismatch before the matching-hash branch on store-held apply)
  and `sources-import` (`plugins/sources-filesystem/src/sync.rs`) to condition store-held writes on
  `Expect::Rev` so concurrent access- or sensitivity-only changes are never overwritten. Added
  deterministic race and contract tests in `plugins/knowledge/tests/it/store_held_apply.rs` and
  `plugins/sources-filesystem/tests/it/store_held.rs`, and updated the step 10 amendments in
  `docs/phases/6-backends/spec.md`.
- **`store-certify` / PostgreSQL CLI teardown under SoftHSM (`#3846`, `#3767`).** Confirmed both
  CI heap-corruption sightings predated PR [#3810](https://github.com/lushly-dev/afd/pull/3810)
  (`21d75ab29`), which moved `umbel store certify --child` off Tokio's `spawn_blocking` pool.
  Closed the remaining teardown gaps: `store-certify` parent now joins its `umbel-store-certify` OS
  thread before returning (`src/commands/store_certify.rs`), `PgRuntime::new()` pre-starts a
  dedicated `umbel-pg-shutdown` reaper thread so async drops hand off `Runtime` without spawning in
  `Drop` (marking teardown unconfirmed if handoff ever fails), and `src/main.rs` requires confirmed
  `wait_for_pg_runtimes_exit` across one-shot, graceful `serve`, and interrupted exits (aborting
  instead of racing C/C++ `atexit` destructors if teardown fails to confirm) and then calls
  `finalize_pkcs11_modules()` (`store-postgres/src/keyservice/pkcs11.rs`, invoking `C_Finalize` on
  idle pinned PKCS#11 modules without `dlclose`) right before `std::process::exit` so SoftHSMv2
  tears down while OpenSSL 3 is still alive. Added held-worker and unjoined-fallback unit tests in
  `store-postgres/src/runtime.rs`, surfaced `store-certify` failure details in
  `tests/it/archive/pg_v3.rs`, and added the looped `certify_child_and_cli_teardown_under_softhsm`
  stress test in `tests/it/certify.rs`.
- **Mounted stdio handshake (`#1175`).** Verified no `umbel.yml` CI recurrence since `#2425`
  added `ChildWatch` diagnostics; left open per issue criteria pending a recurrence with
  `ChildWatch` diagnostics.
