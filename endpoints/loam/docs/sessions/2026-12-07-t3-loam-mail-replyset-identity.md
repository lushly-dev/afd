# Mail V9: a reply set made anew under a reused id

- Date: 2026-12-07
- Area: every other area
- Pull request: not yet opened, on `t3/loam-mail-replyset-identity`

[#4453](https://github.com/lushly-dev/afd/issues/4453), option 2: Saves carry the expected
`createdAt`, with fixes for F7k's findings 278 to 284 (the F7k review in #4498, re-check 42). Mail's
reply-set ids are SQLite `AUTOINCREMENT`, unique only within one database file, so a database file
replaced from outside, as with an older backup, can put another set under an id V9 has read, even at
the revision it read. Option 1, a database identity read with `createdAt`, was rejected: a backup
restored after a migration would share it.

- **277, engine.** `mail-replyset-update` takes an optional `createdAt`, checked in the same
  transaction as the revision, before the state and in the final `UPDATE`'s guard. A mismatch is
  `REPLYSET_CHANGED`, the code a moved revision already gives, since the recovery is the same (read
  the set again), with its own message, a `suggestion` to read again with `mail-replyset-show`, and
  `details.createdAt`, the set's now. Callers without `createdAt`, such as an agent's, keep the
  revision check alone. `tests/f7k_save_names_the_set_it_read.rs` replaces the set under the id
  through SQLite and fails without the check.
- **277, V9.** Every Save names the `createdAt` of the copy its drafts were typed on, and Cancel
  the copy shown. A success carrying another copy is no usable answer.
- **The send, after review.** `mail-replyset-send`, `-part-send`, `-preview`, `-part-preview` and
  `mail-replyset-show` take an optional `createdAt` too: another set under the id is
  `PREVIEW_CHANGED` with `details.createdAt` and a `suggestion` to read again, before the state and
  revision, before the hold and in `begin_replyset_part_send`'s transaction (and its final
  `UPDATE`'s guard). Loam's entry and the README's mark it optional in both sends' previews (N6), so
  a preview of V9's call is of that copy alone and the copilot's call is asked as before. V9 names it
  on each preview and part send, and each question keeps it: a read of another copy, or a Save or
  Cancel refused as made on another (`details.createdAt`), lets the questions of any other copy go,
  since Mail refuses their held sends. So a Cancel refused for another copy needs no second Cancel and
  no automatic one, and "confirming that question now sends nothing" is true when the read after it
  fails. `tests/f7k_send_names_the_set_previewed.rs` replaces the set under a held send's id and
  fails without the check; the transaction's own check is in `f7j_part_send_races.rs`.
- **The review's V9 findings.** A Save refused for another copy records no conflict and, not read
  again, says Mail's refusal (`replacedNotice`), never "Save again"; no conflict is shown over
  earlier writing. A draft on a reply a replacement shows sent stays with the earlier writing until
  the person uses it. Reopening a set keeps no copy the list has replaced. A copy at the same revision
  lets go what was chosen, previewed and noted; Send needs the preview's copy. Writing kept apart
  with `strays` is said neutrally, each sent row's label saying its reply was sent. Each has a
  `review N:` case in a file of its own, `app/test/replysets-copy-*.test.ts` (over
  `replyset-copies.ts`, the identity tests' helpers), so `scripts/findings.mjs prove` replays it
  alone: each failed on the reviewed tree, as did the engine's; the scenario `review-reply-set` gained five steps
  (a Save, preview and send naming another `createdAt` refused, the right one accepted).
- **278.** The shared answer and each question's field are read-only while writing from an earlier
  copy waits for the person's choice, as the replies' fields already were.
- **279.** "Use this writing" keeps writing for a question or reply the copy lacks apart, labelled,
  to copy or discard; a draft on a reply that copy shows sent moves apart at once.
- **280.** Discard of the earlier writing removes only what is shown; writing kept apart for a sent
  reply stays.
- **281.** A read dropped as of an older copy is never shown, even when no read of the set is kept.
- **282.** The order of reads across copies is kept per copy, by the latest start of any read of
  it, so a higher revision begun earlier no longer hands an older copy's read the win.
- **283.** A list row takes its account, story and dates from the read its counts come from.
- **284.** `rowsKey` includes `createdAt`, so a copy at the same revision rebinds the rows.

Each V9 fix has its own case in `app/test/replysets-identity.test.ts` (`finding 277:` to
`finding 284:`; 278 renders the element in happy-dom). All of them failed with `main`'s app sources
and pass with the fixes. 277's and 281's cases also failed with only their own fix reverted. Twelve
older tests that compared the update's input exactly now name `createdAt` (`MADE` in
`replyset-fixtures.ts`), and `recheck 84:`'s template pattern names the added read-only clause exactly.
`scripts/report-test-changes.mjs` found nothing weakened.

Verified on Linux on 2026-12-07, Node 26, after the review's fixes: the mail engine's
`cargo fmt --check`, clippy with and without `test-doubles`, and `cargo test` with and without it;
the mail app's build, `typecheck`, `lint:tokens`, tests (103 files, 722 tests, `plugin.test.ts`'s
`loam plugin check` of the manifest's `optional` among them) and `pack`; every scenario step of
`loam-plugins.yml` against the test-doubles build (the five engine scenarios, and the eleven app
scenarios, `review-reply-set` with its new steps); the desktop's `src-tauri` fmt, clippy, tests and
build and its `test:store`; `pnpm lint:fix`; `pnpm check`. Not run: the desktop WebDriver suite
(Linux CI runs it); its hand deployment in `packages/desktop/test/mail.test.ts` keeps the part
send's preview without `optional`, which still works, as the send checks `createdAt` itself.
`replysets.ts` is at 1,500 lines, the limit: its words and small helpers moved to
`replyset-helpers.ts`, and `replacedNotice` went to `replyset-notices.ts`.

## The review of the second commit

Two reviewers (Claude Opus 5.5 and Gemini 4 Neon, both `high`) read `97c3d1be1`: nine findings,
14 to 22 in the findings record, all valid.

- **One place for another copy (18 to 20).** V9 keeps the copy of the set it last showed
  (`#copyShown`), and `#toCopy`, called with every set shown, lets go what belonged to another: what
  was chosen and previewed, the preview's refusal, the attempt a refusal named, the progress note and
  a command's own result. A replacement read after a reopening, when no set was shown between, is
  now caught (19). With no set shown, writing is judged against the copy Mail's newest read showed
  (`ReplySetSending.copyOf`), so a list row of another copy shown sent never says the earlier writing
  was sent (18). A Save refused for another copy and not read again says Mail's refusal through
  `#pending`, as Cancel's does, so a read of the other copy settles it and a failed read keeps it (20).
- **21.** A part preview or part send refused as of another copy (`madeAnew`) lets go the questions
  asked on any other, as a refused Save or Cancel does.
- **Engine (15, 16, 22).** A read's refusal for another set (`mail-replyset-show`, both previews) no
  longer says "previewed" or "Nothing was sent"; a part command's suggestion names
  `mail-replyset-part-preview`. The terminal's whole-set send passes `createdAt` to the
  `mail-replyset-show` it asks with, so another set is refused before the person is asked. A send
  whose set is replaced after every check before its handler is refused by the send itself.
- **Docs (14, 17).** `plugin.spec.md`'s preview rows name `createdAt`, optional; `engine.spec.md`
  records what is left: a held send without `createdAt` whose replacement reads the same as the
  preview shown is sent without being asked again.

`replysets.ts` is at 1,491 lines: the reply row moved to `replyset-rows.ts` and Cancel's test to
`ReplySetSending.cancellable`. Each V9 fix has its own `review N:` file
(`replysets-copy-reopen-unread`, `-reopen-chosen`, `-save-unread` and `-refused-send`), and the engine's
are `tests/f7k_a_read_of_another_set_says_so.rs`, the CLI case in `cli_replyset_tests.rs` and
`f7k_send_names_the_set_previewed.rs`'s last case.

## The review of the third commit

Two reviewers (Claude Opus 5.5 and Gemini 4 Neon, both `high`) read `315ea60ef`: eleven findings, 23
to 33 in the findings record, nine valid and two overlaps (28 of 23, 33 of 25). They kept finding
one race at a time in V9's per-copy state, so this pass wrote down the rule they break
(`app.amendment.md`, 5, "The copy rule") and made the code follow it:

- **What belongs to a copy.** Notes, notices, a command's own result and what settles it, the
  questions V9 holds, the replies chosen, the preview and its refusal, the attempt a refusal named,
  lost Saves, conflicts and drafts.
- **What changes the copy.** A read of the set or the list, and a refusal naming another copy
  (`details.createdAt`), which now counts as a read of that copy begun when its command began
  (`ReplySetSending.copyNow` with `at`): a read of another copy begun before it is dropped, and what
  the store kept of the other copy goes (29).
- **One place.** `#toCopy` runs when the copy shown changes and now also when a set is reopened on
  another copy whose read fails (32). It lets go every note but the running action's progress
  words (27) and every notice but a failed read's; a command's own result, or a preview's refusal,
  stays when it names the copy now shown, so a Send refused for another copy is said once on it (23).
- **Refused where it lands.** A question raised on a copy other than the one Mail last showed is not
  held, and Cancel needs a question asked on the copy read (26). A lost Save's notice is not said
  over writing from an earlier copy (30), and "Use this writing" is offered only on a set read (31).
- **Engine and docs (24, 25).** The terminal's whole-set and part sends say another set's refusal in
  a send's words, "Nothing was sent", with the part preview suggested for a part send
  (`replysets::for_send`); `plugin.spec.md`'s `mail-replyset-show` row names `createdAt`.

Each V9 finding has its own `review N:` file (`replysets-copy-refused-send-said`, `-late-question`,
`-saved-note`, `-pending-early-read`, `-lost-save`, `-use-earlier-unread`, `-reopen-preview`), two
over `replyset-holding.ts`, which holds one call until the test answers it; the engine's are two
cases in `cli_replyset_tests.rs`. `replysets-copy-interleavings.test.ts` walks the main orders: a
refusal naming another copy before and after an earlier read lands, a preview refused for another
copy, a Save answered on one copy and read on another, reads out of order, and a question waiting
when the list shows another copy. `replysets.ts` is at 1,493 lines: question rows moved to
`replyset-rows.ts` and a send's refusal words to `replyset-outcome.ts` (`sendRefusal`).

## Reviews four to nine and the merge with the unsaved-writing guard (2026-12-08)

Each review pass of two reviewers (Opus 5.5 high, Gemini 4 Neon high) still found races in V9's
per-copy state, fewer each time; every valid finding has its own `review N:` test, proven failing on
the reviewed tree with `scripts/findings.mjs prove`.

- **Recorded as said (34 to 44).** Each per-copy fact records its copy when written: the ceiling,
  the attempt a refusal named, writing kept as sent, a lost Save's notice; `failed()` counts the
  newest read of the copy kept.
- **One answer rule (45 to 58).** `replyset-list.ts` takes list paging and `replyset-said.ts`
  (`CopySaid`) a command's result, attempt and ceiling. Preview and send share `#saidHere`: an answer
  is said for the copy asked on (a preview at its exact revision, a send's own result at any), or
  when it names another copy. Kept writing is keyed by copy and reply.
- **Every show (59 to 67).** `CopySaid.toCopy` drops what is of another set or copy on every show;
  `forget` clears it; a question a newer read of its copy has passed goes; lost Saves are keyed by
  set, copy and field.
- **Drafts (68 to 81).** Another copy's refusal and Use keep a lost Save's outcome; writing kept
  apart is keyed by copy, reply and text, the first base kept; `settled` and `rebase` leave drafts of
  another copy alone; no discard reaches writing that waits from an earlier copy.
- **Merged with #4338's guard.** Writing from an earlier copy counts as unsaved, kept texts and
  strays on any copy as kept apart, and `uncertain` reads lost Saves on every copy.
  `replyset-helpers.ts` and `replyset-rows.ts` gave way to main's homes for the same helpers, and
  `replysets.ts` stays under 1,500 lines with the keystroke rule in `ReplySetDrafts.type` and the
  guard's comparison read in `ReplySetSending.held`.

