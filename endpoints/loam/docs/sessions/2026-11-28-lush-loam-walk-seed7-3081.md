# A closed tab's unsaved mark brought back by a sign-in (#3081)

- Date: 2026-11-28
- Area: phase 3, identity
- Pull request: [#3100](https://github.com/lushly-dev/afd/pull/3100), on `lush/loam-walk-seed7-3081`, for [#3081](https://github.com/lushly-dev/afd/issues/3081)

The seeded walk's seed 7 failed now and then at its last check: a trash of one document was refused
`EDITOR_TAB_DIRTY` for closed tab `t3`, while the chrome had nothing leaving, asking, owed or stalled
for it. The checker was right. This is a product bug a person can meet: in `local` mode, after a
sign-out and a sign-in, a document whose tab an agent had closed while its editor was still saving
could not be trashed or moved until a reload, with a suggestion ("retry once its editor saves them")
that nothing would ever satisfy, and the page's `beforeunload` kept asking for a draft already saved.

**The cause.** A tab another's call closes keeps its unsaved mark in the kernel until the page's
leaving editor saves and clears it (the documents specification's Status deviation 16). A change of
person holds the leaving person's marks for them and takes up the next person's (phase 3's 4.5). In
`local` mode the page's editors are not the person's, so the leave went on saving after the
sign-out, and its clear, sent while no one was signed in, met the empty map of no one and
succeeded. The chrome then owed nothing. At the next sign-in the held mark came back, for a tab no
editor could clear.

A kernel-call trace of the walk (every `editor-close`, `editor-dirty-set`, `editor-move`,
`document-*` and `auth-*` call, with its caller and answer, beside the walk's steps) showed it in
the failing run: `t3` was marked and closed by an agent's `type-close` while the person was signed
in, the person signed out at step 129, the leave's clear landed at about step 147 while signed out,
and the sign-in at step 164 brought the mark back. The walk's path forks on timing: step 102,
`move-held`, draws a tab only while a save is held, so on a slow host the draw is skipped and every
later step comes one place later, and a later fork does the same again. On the usual path a reload at step 120 had signed the person out
before `t3` was marked, and nothing was held; on the shifted one no reload comes between. Each
run before the fix that reached the failing order (signed in at step 119, the next change of
person a sign-in at step 164) failed, and no run that did not reach it failed.

**The fix**, in `kernel/src/documents/editor-state.ts` and `kernel/src/identity/session-settle.ts`:
in `local` mode, where the records are everyone's and a tab id names one tab, a cleared mark of a
closed tab (its leave's save, or the person's own close) also goes from every person's held drafts,
and `beforeunload` is checked again, so it stops asking once no held mark is left. Marks are still held with their person as before, so a mark
whose tab closed while its person was away still holds a trash when they are back, until its leave
clears it. The editors made with the drafts call `forget`, which `session-settle` sets, so neither
module reads the other's maps. Phase 3's 4.5 records the rule. `provider` mode, whose records are
each person's, is unchanged; whether its clear can miss the same way is
[#3087](https://github.com/lushly-dev/afd/issues/3087).

A first design kept a closed tab's mark with the page across a change of person instead. GPT-6.2
Astra's review found three faults in it: a held mark it dropped could be a save's only protection,
`beforeunload` stopped asking, and a mark left live could reach another person's experiment
refusal. The design above has none of them; a unit pins the first.

Tests, in `kernel/src/identity/session-settle.test.ts` under "in `local` mode, a closed tab's mark
cleared under another person is gone from every person's drafts", five seen failing before the fix:
the walk's path; a mark set while no one is signed in, cleared after a sign-in; a held mark of a tab
closed while its person was away; the same tab closed by the next person's own close; and
`beforeunload`. A sixth, a held mark still holding a trash when its person is back, passes before and
after: it guards the first design's fault. Beside them, a `provider`-mode unit (two people, each with
a tab `t1`) passes before and after and fails with the `local`-only guard removed. One Chromium test
in `web/test/browser/documents/editor.test.ts`, "a closed tab whose leave saves while signed out has
no mark when its person signs in again (#3081)", takes the walk's path through the real chrome. It
failed with the walk's own refusal and suggestion.

Failure rates, `test:walk`'s seed 7 with Chromium's CPU throttled 4x through CDP (as in #3074's
session), three runs at a time on the Windows machine, 2026-11-28. "Forced" runs skip step 102's
draw, an uncommitted switch used only to measure, which puts the walk on the shifted path; a later
fork still decides whether a run reaches the failing order. Completed runs only:

| Seed 7, 4x throttled, on the Windows machine | Runs | Failed | Reached the failing order |
| --- | --- | --- | --- |
| Before the fix, `main` at `51034aa6b` | 16 | 1 | 1, which failed |
| Before the fix, forced | 6 | 1 | 1, which failed |
| The first design, on `main` at `51034aa6b` | 21 | 0 | 0 |
| The first design, forced | 6 | 0 | 0 |
| The fix, on `main` at `44c2b141b` (with #3086) | 21 | 0 | 0 |
| The fix, forced | 6 | 0 | 0 |

So the fix passed the issue's 20 throttled runs in a row (21), but no run after it reached the order
that fails. What shows that order fixed is the Chromium test above, which takes it every time and
failed before the fix. The "before" runs ran in a separate worktree at `51034aa6b`, so this branch
was never reverted in place; three runs cut short when the session was restarted are not counted.

Budgets (`pnpm budget`, 2026-11-28): `late-editor` 17,514 to 17,548 of 18,000 and
`late-identity` 70,068 to 70,149 of 70,600 bytes. No ceiling raised.

Not done:

- The session image: no run in a container from `loam-os-session:2898`. The Windows machine's
  process-launch failures (0xC0000142) came only when the session itself was restarted, so the runs
  stayed on the Windows machine.
- `provider` mode: [#3087](https://github.com/lushly-dev/afd/issues/3087), raised by both reviews; the `provider` unit pins that this fix leaves it alone.
- A narrow window, traced by the focused review and not run: just after a change of person, before
  the chrome marks a shared editor's draft again, the person's own `editor-close` closes its tab with
  no prompt and clears every held mark of it, while that editor's leave still saves. If the leaving
  person signs in again before that save lands, a trash of the document is not refused. The kernel's
  open-tab gap in that window predates this change (`session-settle.test.ts`'s "closing it loses
  nothing of Bea's").
