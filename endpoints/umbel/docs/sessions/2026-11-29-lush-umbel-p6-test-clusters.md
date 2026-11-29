# Phase 6 step 3: test clusters (`umbel-testkit-pg`, SoftHSM, `backends` CI job)

- Date: 2026-11-29
- Area: phase 6, backends
- Pull request: [#3344](https://github.com/lushly-dev/afd/pull/3344), on `lush/umbel-p6-test-clusters` ([#3305](https://github.com/lushly-dev/afd/issues/3305))

Added `endpoints/umbel/testkit-pg/` (`umbel-testkit-pg`, `publish = false`, zero new third-party
dependencies in `endpoints/umbel/Cargo.lock`), quarantined beside `umbel-testkit-idp` in
`scripts/release/inventory.json`, `architecture.json`, `scripts/repository-contract.test.mjs` and
`endpoints/umbel/tests/it/no_auth_server.rs`. It starts throwaway local PostgreSQL clusters from
the system's `initdb`, `postgres` and `psql` (or `UMBEL_PG_BIN_DIR`) with a fresh per-cluster
`rcgen` test CA, valid server certificate (`127.0.0.1`, `localhost`), wrong-host certificate
fixture (`wrong-host.invalid`), unrelated CA fixture, `hostssl` + `scram-sha-256` enforcement,
least-privilege `umbel_runtime` and schema-owning `umbel_admin` roles, and fast shutdown plus
temporary-directory cleanup on drop. It also initialises isolated SoftHSM PKCS#11 tokens via
`softhsm2-util` (or `UMBEL_SOFTHSM2_UTIL` / `UMBEL_SOFTHSM2_MODULE`) and fails closed when any
binary or module library is missing.

Checked PostgreSQL 19 availability: PostgreSQL 19.0 reached GA on 2026-11-19 (EOL 2031-11-19) and
is packaged in PGDG `apt.postgresql.org` (`postgresql-19`) and Homebrew (`postgresql@19`). Added
the `backends` job to `.github/workflows/umbel.yml` running `umbel-testkit-pg`'s clippy and tests
against PostgreSQL 16, 18 and 19 with SoftHSM on Linux (every PR and merge group) and Homebrew
PostgreSQL 18 + SoftHSM on macOS (daily and manual). Wired its generated local suite entry via
`scripts/sync-ci.mjs` (`pnpm ci:sync`) and `scripts/affected.mjs` (`TOOLS` + fail-closed
`missingTools`, gated to `linux` and `darwin` since Windows is phase 7), documented the binaries in
`SETUP.md`, and recorded the amendments in `endpoints/umbel/docs/phases/6-backends/spec.md` and
D135/D147 of `endpoints/umbel/docs/decisions.md`.

Verified 2026-11-29 on macOS (PostgreSQL 17.11 and SoftHSM 2.7.0): `umbel-testkit-pg` unit and
integration tests (12 tests, including genuine MD5/password/trust auth negotiation, superuser
SCRAM enforcement, unloadable SoftHSM module refusal, and drop cleanup), `cargo fmt`,
`cargo clippy`, `scripts/affected.test.mjs`, `scripts/sync-ci.test.mjs`,
`scripts/merge-group-contract.test.mjs`, `scripts/repository-contract.test.mjs`,
`check-boundaries`, `check-test-discovery`, and `pnpm check` (remote CI covers PostgreSQL 16, 18
and 19 on Linux, macOS daily PG 18, MSRV 1.97, and Windows Clippy).

Left for later steps: `umbel-store-postgres` (step 4a onward) and Windows backend support (phase 7).
