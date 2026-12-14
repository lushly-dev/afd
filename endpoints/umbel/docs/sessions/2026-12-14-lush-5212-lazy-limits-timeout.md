# Preserve WORKSPACE_SHARED_TIMEOUT on LazyLimits first open (#5212)

- Date: 2026-12-14
- Area: every other area
- Pull request: [#5223](https://github.com/lushly-dev/afd/pull/5223), on `lush/5212-lazy-limits-timeout`

Closes [#5212](https://github.com/lushly-dev/afd/issues/5212). When a host called `LazyLimits::get()`
for the first time while another connection held `BEGIN IMMEDIATE` on `state/shared/limits.sqlite3`
past `store.lock_timeout_ms`, the call failed with `INTERNAL_ERROR` instead of retryable
`WORKSPACE_SHARED_TIMEOUT` (`details.store = "limits"`):

- **`umbel-store-embedded` (`SqliteLimits::open`):** Wrapped SQLite open, WAL setup, schema
  initialization, and startup purge in `open_patiently(STORE, lock_timeout_ms, ...)`, matching
  `SqliteNonces`, `SqlitePerson`, `SqliteTasks`, and `SqliteUsage`.
- **`umbel` (`SqliteLimits::open_shared`, `LazyLimits::get`, `PersonService::limits_in`):** Added
  `SqliteLimits::open_shared` returning `Result<Self, SharedError>` via `from_state_error`, keeping
  `SqliteLimits::open -> Result<Self, WorkspaceError>` for startup callers. `LazyLimits::get()` and
  `PersonService::limits_in()` now use `open_shared` so lock timeouts surface as retryable
  `WORKSPACE_SHARED_TIMEOUT` (`details.store = "limits"`) while other failures remain
  `INTERNAL_ERROR`.
- **Regression tests:** Extended `shared::limits::tests::a_held_store_times_out_as_retryable` with
  `SqliteLimits::open_shared` assertions and added
  `limits::a_locked_limits_store_on_first_lazy_open_returns_shared_timeout` in
  `endpoints/umbel/tests/it/limits.rs` (proved failing against base with `INTERNAL_ERROR` before the
  fix, and passing after, including post-`ROLLBACK` recovery).
