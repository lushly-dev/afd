# Sealed event errors, typed migrate and upgrade classes, a linked journal folder (#4872)

- Date: 2026-12-13
- Area: every other area
- Pull request: [#5108](https://github.com/lushly-dev/afd/pull/5108), on `t3/sanitize-umbel-errors`

Closes [#4872](https://github.com/lushly-dev/afd/issues/4872), the three gaps the review of
[#1931](https://github.com/lushly-dev/afd/issues/1931)'s third pull request deferred. Each gap
was first reproduced by a test that failed on `main` at `25fd7dd55`:

- **Sealed callers saw paths.** `event-list`'s catch-up and tail, its stored cursor's I/O error,
  `event-ack`'s tail and `write_cursor`, and `space-list`'s catch-up and tail used
  `EventsError::to_command_error`, so a sealed caller (D125) saw the stream's or cursor file's
  absolute path and a damaged line's number. Each now goes through
  `EventsError::to_caller_error(seals)`. A cursor key that cannot be read, which only a sealed
  caller reads, now keeps its code with a message and suggestion naming no path. Tests in
  `tests/it/cursor_v1.rs`: a damaged stream tail, a cursor file that cannot be read or written,
  and a short cursor key.
- **Classes came from substrings.** Migration and upgrade are now variants, not phrases matched
  in a message that begins with a path: `LineError::MigrationRequired` and `UpgradeRequired`
  (renamed from `Unreadable`), `StateError::MigrationRequired` and `UpgradeRequired`, and a new
  `StoreError::UpgradeRequired` in `umbel-store`, with `LineError::into_state` and `into_store`;
  the same in the embedded log's `LogError` and the host's `EventsError`.
  `JournalEntryView::event` and `Event::from_entry` now return `LineError`. The PostgreSQL log
  maps them on a read and in `event-rebuild`. `umbel-store` has not been published, so its changed
  trait breaks no release. Tests: `events::error::tests`, `umbel-store`'s `line_error_tests` and
  `umbel-store-postgres`'s `line_class_tests`.
- **A linked journal was rewritten with no backup.** `workspace migrate` now refuses a
  `state/journal/`, a closed segment or an active `state/journal.jsonl` that is a symbolic link
  before it takes the backup, as it already refused a linked spaces, space or cursors folder.
  Test: `migrate_fixtures::a_linked_journal_folder_or_file_is_refused_and_nothing_changes`.

Verified 2026-12-13 on shadow-3 with `TMPDIR` private and `RUSTC_WRAPPER=` unset: the suites the
pull request lists.
