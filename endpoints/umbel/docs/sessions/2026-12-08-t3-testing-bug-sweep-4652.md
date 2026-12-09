# The handle-lock move tests wait 5 s for PostgreSQL (#4652)

- Date: 2026-12-08
- Area: phase 6, backends
- Pull request: [#4752](https://github.com/lushly-dev/afd/pull/4752), on `t3/testing-bug-sweep-4652`

[#4652](https://github.com/lushly-dev/afd/issues/4652): `moves::pass11`, `pass12` and `pass13`'s
`..._under_handle_lock` tests set `store.lock_timeout_ms = 200` so that their `STORE_BUSY` phases
are quick. PostgreSQL takes the same value as its pool wait and as the bound on the whole TCP, TLS
and SCRAM handshake ([phase 6 specification](../phases/6-backends/spec.md), sections 3.1 and 4.2),
so on a loaded runner the first `store-init` timed out connecting to `pg1` and answered
`STORE_UNAVAILABLE` before any lock was taken.

Reproduced on an 8-core Linux host with PostgreSQL 16 and 24 busy processes (load 24 to 57): the
three tests failed in each of three runs at 200 ms and five runs at 2 s. At 200 ms pass11 failed at
its first `store-init` with the CI log's `STORE_UNAVAILABLE` every time. At 2 s the failures were
spread over the first `store-init`, the move, seeding the space and a crash child, and each whose
message was printed answered `STORE_UNAVAILABLE`. At 5 s, the store's default, which every other
move test against PostgreSQL inherits because `render_move_toml` sets no `lock_timeout_ms`, they
passed in five of five runs. The three tests now share `HANDLE_LOCK_PG_TIMEOUT_MS` in
`tests/it/moves/mod.rs`, which records the reason. The product is unchanged: the specification ties
the handshake bound to `lock_timeout_ms` on purpose. The tests' in-process `StoreOptions` keep 200
ms, since they open only the embedded store.
