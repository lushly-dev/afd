# Phase 6 step 11e, the move from IndexedDB

- Date: 2026-11-30
- Area: phase 6, hosts and distribution
- Pull request: [#3548](https://github.com/lushly-dev/afd/pull/3548), on `lush/loam-desktop-store-move-11e`

Step 11e of 10.5 (#1928), after 11d (#3518). A desktop profile still on the webview's
IndexedDB now moves into the store file at its next start. The move reads IndexedDB in one
transaction, sends it in chunks, reads every row and entry back and compares it, and commits
with counts and SHA-256 digests. Only then does it drop each database, in an exclusive
upgrade that checks it still holds what was moved, keeping no copy (D183). An interrupted move begins again; a drop left half done finishes at the next start;
anything IndexedDB holds that the move did not verify is kept, with a notice. A failed move
boots that run on IndexedDB with the notice, and the next start tries again.

The move is `web/src/desktop-move.ts`, a chunk of its own that the store's chunk loads only
when IndexedDB holds something. D52's S1 and S2 now measure the file through its IPC, with a
10,000-record list for #1753. `docs/guides/desktop-store.md` says all of it for the person.
The architecture's Stores row and Persistence paragraph, D160's and D106's notes, the
specification's status (seven deviations) and section 14's rows are updated.

Verified on Windows (Hero, WebView2 158) on 2026-11-30. `test:store` passed 62/62; against
the code before the review's fixes, 11 of its cases fail. `store-file`'s move cases passed
under `tauri-driver`. D52's S2 was 2,132, 1,840 and 2,237 ms over three runs, against its
2,000 ms ceiling, enforced on Windows; S1's p95 was 24.0 to 25.5 ms. The web budget passed.

The two reviews (Astra, Opus) found a queued `deleteDatabase` that could erase later
writes, a lost commit that could fall back to IndexedDB, and a snapshot check that missed
missing rows, among others; all are fixed, with tests.

Found on the way: under `msedgedriver`, WebView2's profile doesn't survive a relaunch in the
desktop suite, so the desktop move cases run within one session and use a page reload as the
interruption. S2 on the file ran at or over its Windows ceiling, 2,771 ms on `windows-latest`. Every write is
a fully synced commit (D102): 928 ms for 1,000 through `store_harness` alone, and WebView2's IPC
adds about as much. The coordinator raised S2's Windows ceiling on the file to 3,500 ms
(the specification's 14.1, 2026-11-30), which also records the two budget rows as
`CEILING_AMENDMENTS` entries in case the merge lands after D115. S1, at 45.6 ms against 50 on
`windows-latest`, is a margin risk. A generic `store_open` refusal that is read as an older host
(11d) is filed as its own issue.
