# Sources-filesystem oversized skip, delete-retry propagation and status count (#6263)

- Date: 2026-12-28
- Area: every other area
- Pull request: TBD, on `t3/ready-lushly-dev-afd-6263`

Fixed three faults in `endpoints/umbel/plugins/sources-filesystem/src/` tracked by
[#6263](https://github.com/lushly-dev/afd/issues/6263):

1. `sync_collection` in `src/sync.rs` now checks `candidate.size > collection.info.max_file_bytes`
   before the per-run file and byte budgets (`MAX_RUN_BYTES`), so oversized files (including files
   over 64 MiB) skip with `SOURCE_TOO_LARGE`, record state, spend no budget, and let later files
   sync and removed files clean up. `previous` is seeded from `import.after` so an import that
   stops on the first candidate after `after` preserves `stoppedAfter`.
2. `Sync::remove` in `src/sync.rs` now propagates non-`NotFound` errors on the `Expect::Any` retry
   after `HostError::Conflict` instead of swallowing them with `.ok()`, keeping the file's sync
   state entry intact for the next run.
3. `inspect` in `src/status.rs` skips removed entries with `seen.stored.is_none()`, so removed
   skipped files are not counted in `deleted` or `changedSinceLastSync`.

Verified on 2026-12-28 with `cargo test --locked --no-fail-fast -p umbel-plugin-sources-filesystem`,
`cargo clippy --locked -p umbel-plugin-sources-filesystem --all-targets -- -D warnings`,
`cargo fmt --all --check`, `pnpm check`, and `node scripts/report-test-changes.mjs --prove-added`
(5/5 new tests proved `failed-as-expected` against base `5d25ec8f`).

Follow-ups noted during cross-provider review (outside #6263):
- Saving partial state before returning a mid-run deletion error in `sync_collection` so earlier
  deletions in the same run cannot look unchanged if restored with identical size and mtime before
  the next successful sync.
- Aligning `sources-status` with `sources-sync` for same-id renames (`README` -> `README.md`),
  where `sources-status` currently counts the old path as deleted while `sources-sync` keeps the
  document.
