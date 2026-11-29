# Phase 6, the owner's answers to Q7 and Q8 on the store file

- Date: 2026-11-29
- Area: phase 6, hosts and distribution
- Pull request: [#3326](https://github.com/lushly-dev/afd/pull/3326), on `t3/loam-store-q7-q8-answers`

The owner answered phase 6's Q7 and Q8 through Focus on 2026-11-29 and accepted the
coordinator's approval of 10.5's store-file amendment (#3154) as it stands. Q7, against the
recommendation: the desktop backs its store up by itself at each start (D182). Q8, as
recommended: the move from IndexedDB keeps no copy of the old data (D183).

10.5 gains an "Automatic backups" subsection for step 11d: at each start of a `ready` file,
before the page opens the store, an online-backup copy to `<app data>/backups/` checked with
`integrity_check`, the five newest kept, and a failed copy never blocking the start
(`DESKTOP_STORE_BACKUP_FAILED`, `store_open`'s `lastBackup`, a notice). Step 11d's row, P6-D8,
section 16's code, section 18's backup row and step 11e's row carry the answers; the decision
log gains D182 and D183 and D160's note; STATUS.md's overview drops Q7 and Q8 from the open
decisions. The file name and the notice are this session's choices; retention, five, was proposed here and confirmed by the owner the same day. They are within
the owner's answer, which said only "a copy at each start, keeping the last few".

Reviewed by Claude Opus 5.5 `high` and Gemini 4 Neon `high` (reported as `gemini-4-neon-high`)
on the first draft. Both found the copy could keep a half-written file as good and that
`store_open`'s row lacked `lastBackup`; Neon also found one-second names colliding in P6-D8's
six starts, Opus the cold-start claim that no copy is made in section 14's run. All fixed: a
`.partial` renamed only after `integrity_check` and a sync, millisecond names, the copy taken on
the host's connection before the window, D182 split into the owner's answer and this
specification's choices, the conformance lists, and the stale "open" wording.

Verified 2026-11-29 with `node scripts/check-doc-lines.mjs` and `pnpm verify` on the branch.
Steps 11d and 11e are not started; #1928 stays open.
