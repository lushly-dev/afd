# umbel-testkit-pg

**Test-only.** Throwaway local PostgreSQL clusters and SoftHSM PKCS#11 tokens for Umbel's phase 6
backend tests (phase 6 specification, sections 1, 4.2, 4.7 and 9, step 3, D147). Use it from
`[dev-dependencies]` only; it is `publish = false`, quarantined in the release inventory with no
route, and ships no binary.

- Starts clusters from the system's `initdb`, `postgres` and `psql` binaries (or `UMBEL_PG_BIN_DIR`
  when set), and initialises tokens with `softhsm2-util` (or `UMBEL_SOFTHSM2_UTIL` /
  `UMBEL_SOFTHSM2_MODULE` when set). Never downloads a server or skips when a binary is missing.
- Binds `127.0.0.1` on an ephemeral port with a fresh per-cluster test CA (`rcgen`), a valid server
  certificate for `127.0.0.1` and `localhost`, and a wrong-host certificate fixture
  (`wrong-host.invalid`) for `verify-full` negative tests.
- Enforces TLS (`hostssl`) and `scram-sha-256` over TCP by default (rejecting `hostnossl`), with a
  dedicated least-privilege runtime role (`umbel_runtime`) and schema-owning admin role
  (`umbel_admin`), both non-superuser and `NOBYPASSRLS`.
- Stops its `postgres` process and removes its temporary data, socket, TLS and token directories on
  drop.

```rust
let cluster = umbel_testkit_pg::PgCluster::start()?;
let token = umbel_testkit_pg::SoftHsmToken::new()?;
// Connect over TCP with verify-full TLS (cluster.tls().ca_file()) and SCRAM channel binding,
// using cluster.runtime() or cluster.admin(), and token.module_path() / token.config_path().
```

## Environment overrides

| Variable | Purpose |
| --- | --- |
| `UMBEL_PG_BIN_DIR` | Directory containing `initdb`, `postgres`, `psql` (and `pg_ctl` / `pg_dump`); overrides `PATH` |
| `UMBEL_SOFTHSM2_UTIL` | Path to `softhsm2-util`; overrides `PATH` |
| `UMBEL_SOFTHSM2_MODULE` | Path to `libsofthsm2.so` / `libsofthsm2.dylib`; overrides standard search paths |

## Suite

`cargo test --locked -p umbel-testkit-pg` exercises PostgreSQL cluster startup, TLS `verify-full`
with SCRAM-SHA-256 channel binding, non-TLS refusal, wrong-host and untrusted-CA rejection, runtime
and admin role boundaries, distinct `pg_control_system()` cluster identifiers across two clusters,
SoftHSM token initialisation, fail-closed binary discovery, and drop cleanup.
