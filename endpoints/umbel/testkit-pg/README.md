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
- On Linux, keeps throwaway cluster folders in `/dev/shm` when available, writable, and with at
  least 4 GiB free (otherwise falls back to the normal temporary directory; `UMBEL_PG_TMPDIR`
  overrides both). Runs `initdb --no-sync` and sets `fsync = off`, `synchronous_commit = off`, and
  `full_page_writes = off` by default; pass `PgClusterOptions::new().with_durable(true)` for
  throughput/latency or durability-settings tests.
- Caps concurrent clusters per test process at 8 (`DEFAULT_MAX_CLUSTERS`, overridable via
  `UMBEL_PG_MAX_CLUSTERS`). Tests that need several clusters at once acquire them together with
  `PgCluster::start_many` / `PgCluster::start_many_with` (or opt out with
  `with_concurrency_exempt(true)` when starting an extra cluster mid-test). Because the cap is
  per test process, helpers such as `run_with_isolated_softhsm` that re-exec the test binary get
  their own process gate of 8.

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
| `UMBEL_PG_TMPDIR` | Parent directory for throwaway PostgreSQL cluster folders; overrides `/dev/shm` and the system temporary directory |
| `UMBEL_PG_MAX_CLUSTERS` | Maximum concurrent PostgreSQL clusters per test process (positive integer; default `8`) |
| `UMBEL_SOFTHSM2_UTIL` | Path to `softhsm2-util`; overrides `PATH` |
| `UMBEL_SOFTHSM2_MODULE` | Path to `libsofthsm2.so` / `libsofthsm2.dylib`; overrides standard search paths |

## Suite

`cargo test --locked -p umbel-testkit-pg` exercises PostgreSQL cluster startup, TLS `verify-full`
with SCRAM-SHA-256 channel binding, non-TLS refusal, wrong-host and untrusted-CA rejection, runtime
and admin role boundaries, distinct `pg_control_system()` cluster identifiers across two clusters,
SoftHSM token initialisation, fail-closed binary discovery, and drop cleanup.
