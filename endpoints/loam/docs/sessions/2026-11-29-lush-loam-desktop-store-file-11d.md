# Phase 6 step 11d, the desktop's store file

- Date: 2026-11-29
- Area: phase 6, hosts and distribution
- Pull request: [#3518](https://github.com/lushly-dev/afd/pull/3518), on `lush/loam-desktop-store-file-11d`

Step 11d of 10.5 (#1928), after 11c (#3210) and the owner's answers to Q7 and Q8 (D182, D183).
The Rust host now owns `<store dir>/loam.sqlite`: `store.rs` makes `SqliteAdapter`'s schema with
the desktop's `journal` and `desktop_meta`, takes `store.lock` first in setup (a process that loses
it serves only the bundled shell, whose `store_open` answers `DESKTOP_STORE_LOCKED`), keeps one
connection on its own thread, issues one lease per page load and ends it on `on_page_load`'s
`Started`, and serves `store_open`, `store_read`, `store_write` and `store_move`, each behind
`from_shell`. `store_query.rs` pushes `list`'s equality keys into SQL, deciding a row only where
SQLite stringifies a field as JavaScript does. `store_backup.rs` adds `loam-desktop store backup
--out` and `store path`, and the automatic copy at each start of a `ready` file, five kept.
`examples/store_harness.rs` serves the same handlers over stdio.

In `web`, `desktop-store.ts` holds `DesktopStoreAdapter`, `DesktopJournalSink` and the boot's
choice, in a chunk `host.ts` loads only with Tauri's `invoke`: a `ready` file, or a profile whose
IndexedDB holds nothing, boots on the file; a profile with records in IndexedDB stays there with
the file `empty`, for 11e's move. The kernel's `document-list`, trash expiry and palette index
pass their equality keys. The batch's `createOnly` runs the support entry's `isCreateOnly` and
`recordExists` (#3351) over its own earlier writes.

Verified on Windows (Hero, WebView2 158) on 2026-11-29: `cargo test` for the store's 21 units,
`tests/origin.rs` and `tests/store.rs`, `cargo fmt` and `clippy -D warnings`; `pnpm -F
@lushly-dev/loam-desktop test:store` 45/45 (the contract every case, the differential test, the
`createOnly` overlay and race, the journal sink's cases, the boot's choice); the whole
`test:desktop` WebDriver suite under `tauri-driver`, 119/119 in 23 files; the web budget. Seen
failing first: the differential test against a host without the U+0000 candidate rule, the
`createOnly` case against an adapter that ignores the batch's own writes, and the kernel's key
test before the kernel change.
`pnpm verify` ran on the final tree; its summary is in the pull request.

The spec's status records sixteen deviations (its step 11d entry), the last nine from the review, the verify run and Linux CI. Left for 11e: the move's steps
1 and 3 to 6, its notice and fallback, D52's S1 and S2 on the file, and the guide.
