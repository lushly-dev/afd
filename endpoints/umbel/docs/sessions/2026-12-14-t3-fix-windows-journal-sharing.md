# Fix Windows journal sharing violation on concurrent reads (#5220)

- Date: 2026-12-14
- Area: every other area
- Pull request: [#5232](https://github.com/lushly-dev/afd/pull/5232), on `t3/fix-windows-journal-sharing`, for [#5220](https://github.com/lushly-dev/afd/issues/5220)

Fixed `os error 32` (`ERROR_SHARING_VIOLATION`) flakes in
`multi_process::two_hosts_interleave_two_hundred_mutations_without_a_gap` on Windows:

- **Root cause (`umbel-windows`):** `ensure_owner_only_file` called `create_owner_only_file`,
  which opened newly created files with `CreateFileW(..., dwShareMode = 0)` before immediately
  dropping the handle. During initial `state/journal.jsonl` creation (and after every segment
  rotation), concurrent lock-free readers calling `File::open` in `stream_entries_after` hit
  `ERROR_SHARING_VIOLATION` (`os error 32`). `ensure_owner_only_file` now creates missing files
  with `FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE` while keeping atomic `D:P`
  owner-only DACL creation and `FILE_FLAG_OPEN_REPARSE_POINT`; `create_owner_only_file` stays
  exclusive (`dwShareMode = 0`) for staged secret creation.
- **Reader resilience (`umbel-store-embedded`):** `open_for_read` in `state/events/journal.rs`
  retries transient Windows `ERROR_SHARING_VIOLATION` (`os error 32`) on `File::open` with
  bounded exponential backoff (500 ms budget). Persistent sharing violations surface `os error 32`
  once the retry budget expires, while `NotFound` and all other I/O errors return on the first
  attempt; gap detection and torn-tail tolerance are preserved.
- **Verification (2026-12-14):** Added Windows unit tests in `umbel-windows` and
  `umbel-store-embedded` (`journal_tests.rs`, seen failing on base before the fix) and ran
  `multi_process::two_hosts_interleave_two_hundred_mutations_without_a_gap` 30 consecutive
  times on Windows with 0 failures.
