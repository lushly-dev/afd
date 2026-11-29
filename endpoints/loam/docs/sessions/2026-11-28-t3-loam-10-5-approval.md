# Phase 6, the approval of 10.5's store-file amendment

- Date: 2026-11-28
- Area: phase 6, hosts and distribution
- Pull request: [#3154](https://github.com/lushly-dev/afd/pull/3154), on `t3/loam-sqlite-store-10-5-approval` ([#1928](https://github.com/lushly-dev/afd/issues/1928))

The coordinator approved [10.5](../phases/6-hosts/spec.md#105-the-store-and-d52s-measurement)'s
amendment of 2026-11-27 (#3005), the desktop's store in a SQLite file the Rust host owns, under
the owner's standing grant. Before approving, this session settled the three notes from the
focused review of `0979ff19` and ran a fresh re-check.

The three notes. **Stranded records:** step 2 no longer trusts `indexedDB.databases()`. It opens
`loam-store` and `loam-journal` by name with an `upgradeneeded` handler that aborts, so an absent
database is not created, and only that `AbortError` reads as absent; any other failure leaves
the file not `ready`. The other option, letting a `ready` file with no `movedFrom` and no
records take a move, was not chosen: it reopens `store_move` on a file the kernel has already
written (its journal, at least), which `begin` would wipe, and it weakens the "closed once
`ready`" rule the Rust units test. **Old macOS:** with `sharedWebviewStore`, the shell opens no
IndexedDB database at any step, so step 1's checks do not run and no false notice shows.
**Wording:** "stage" is now "step" wherever the move's numbered steps are meant, in 10.5 and in
section 20.

The re-check, Gemini 4 Neon `high`, of `03d0660a` found five blockers, all confirmed against the
text and fixed in `7f9ecc7d`: the journal sink took `journalLast` from `store_open` (0 before a
move), so the first append after a move would conflict, and `commit` now answers
`{ journalLast }`; 10.5's Rust units said `store_open` ends the lease, contradicting its
row; `commit` lacked the `digests` that `moved_from` stores; the host was to log a drop it
cannot see; and SQLite's JSON1 compares keys only up to U+0000, so such keys are not pushed and
a row holding `\u0000` is always a candidate. It also asked for a fail-closed probe, `abort`
before a zero-count commit from `moving`, `store backup`'s `create_new`, the CLI's own
`%LOCALAPPDATA%` resolution and the batch-failure wording, all applied. Its note that D115 ends
on 2026-11-30 was not applied: 11d adds the chunk row under whatever rule then governs ceilings.
A focused re-check of `7f9ecc7d` found the five closed and called it approvable; its one
improvement (`sync-ci.mjs` must learn the `test:store` step) is applied.

The pull request's first review, Opus 5.5 `high` and Gemini 4 Neon `high`, approved with no
blocker. Their improvements are applied: the shapes of `rows`, `journal`, `counts` and
`digests` and the bytes each digest covers; codes for the store's state refusals; an `abort`
refused as `ready` read as a landed commit; no IndexedDB fallback with `sharedWebviewStore`; a
database with no object store read as empty by the probe; duplicate JSON members named outside
the pushed-down guarantee; 10.2's capability line, section 20's Order and the lease sentence
brought in line with the approval. One was skipped: the Status bullet keeps "Proposed ..., not
yet approved" ahead of "Approved ...", as 10.8's bullet does, since the state block records
history.

A focused pass (Opus 5.5 `high`) over those fixes approved and asked for five more, all
applied: section 16's `DESKTOP_STORE_MOVE_FAILED` row covering the new refusals and fallbacks,
the probe deleting an empty shell rather than reading it as empty, `moved_from`'s full shape,
the digest's exact bytes, and the duplicate-member wording.

Q7 and Q8 stay the owner's and open. Steps 11c to 11e are not started; 11c follows this. The
gates run on the branch are in its pull request's test plan.
