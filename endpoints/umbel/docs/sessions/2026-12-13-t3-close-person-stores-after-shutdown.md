# Break Arc cycle through PersonService so person and limits stores close (#5067)

- Date: 2026-12-13
- Area: every other area
- Pull request: [#5142](https://github.com/lushly-dev/afd/pull/5142), on `t3/close-person-stores-after-shutdown`

Closes [#5067](https://github.com/lushly-dev/afd/issues/5067). Dropping a `Host` configured with
a person page previously left `state/shared/person.sqlite3`, `state/shared/limits.sqlite3`, and
`state/shared/nonces.sqlite3` (and their `-wal`/`-shm` sidecars) open because
`PersonService.registry` held a strong `Arc<CommandRegistry>` while the registry held
`PersonService` via `ScopePolicy::set_person` (hosted modes) and `local_gate`/`local_page_cell`
(local mode):

- **Broke the cycle:** `PersonService.registry` is now `Weak<CommandRegistry>`, matching the
  existing `Weak<CommandRegistry>` back-references in `workspace_doctor`, `store_restore`, and
  `plugins/pipelines`. If the registry is gone, `PersonService::check` fails closed with
  `INTERNAL_ERROR` and `PersonService::preview_page` returns `PreviewPage::unavailable`.
- **Preserved standalone listener lifetimes:** `PersonPage` (which lives only inside
  `HttpServer`'s router, never inside `CommandRegistry`) retains `Option<Arc<CommandRegistry>>`
  from `PersonService::registry()` so standalone `person_server` and `local_person_server`
  listeners still render previews even if `Host` is dropped while they serve.
- **Preserved `#5061` canary checks and added handle-closure regression tests:** Added
  `dropping_host_after_shutdown_closes_person_and_limits_stores` in `tests/it/person_page.rs`,
  `tests/it/person_page_gateway.rs` (exercising a standalone `[http.person]` listener outliving
  `Host`), and `tests/it/person_local.rs` (with deterministic `Stdio::close().await`), checking
  `usage.sqlite3` as control alongside `person.sqlite3`, `limits.sqlite3`, and `nonces.sqlite3`
  via Linux `/proc/self/fd`, cross-platform SQLite WAL/SHM sidecar cleanup, `fs::remove_file`,
  and `Weak::strong_count() == 0`. All three failed as expected against `main` (`63071b1d7526`).
