# A write that was running when its project was archived replays

- Date: 2026-12-25
- Area: every other area
- Pull request: on `lush/loam-archive-replay`, for [#5933](https://github.com/lushly-dev/afd/issues/5933)

An entry is written when its call ends. So a write still running when its project was archived came after the archive in
the journal, and a replay refused it and stopped with `REPLAY_DIVERGED`, though nothing went wrong live. The same
happened for an app switched off, and for a project closed to the person, while a call ran.

- **The entry now says what let the call through** ([phase 2's 10](../phases/2-scope-projects/spec.md#10-journal-and-replay-with-scope)):
  `context.passed` names the checks the call passed that the state at its place in the journal may refuse. A replay takes
  those checks of that call as passed and runs everything else again. This is the third way the issue lists.
- **A change undone counts too.** A restore takes effect before its entry is written, which may wait for a slow read, and so
  does an app switched on again, which waits for its server. The kernel keeps the project or app as it was until then.
- **An ordinary entry does not grow.** Only a call that crossed such a change has the field.
- **No caller can write it.** The kernel drops a `passed` it is given, and believes one only in a replay.
- **What was turned down:** holding the archive's entry until the running writes ended. The archive's own answer then
  waited too, for up to a minute, and other commands saw the change before its entry.
- **Covered:** a person's and an agent's calls, queries too, the document commands, a kit document's content, a call the
  person confirmed, alone or in a group, a notice's action, `autonomy-set`, `setting-set` and `setting-reset`, and a call
  that was let through and then failed, threw or timed out.
- **The checks after an answer have their own names.** A call a person confirms is checked again before it runs. When that
  check refuses it, the entry keeps what let the call in and showed the person the question, and the refusal stays one.
- **An app switched off while it still connects** ends that attempt, which could take 10 seconds, or 20 behind a person's
  confirmation. Both changes answer at once, and are journaled in the order they were made. Any other change to the app, such as
  trusting it, waits for the attempt.
- **A refused read of a project waits for no change to one.** An agent member's `project-get`, `project-summary-get` or
  `project-review-get`, refused as the project closed, says that a replay takes its answer from the entry. A project closed to
  the agent, one that just closed and one that is not there answer the same, and as soon.
- **A mark that is too long** for the journal's 4 KB is left out, and a replay stops there and says so.
- **An app's call to another app** is covered too, also when the calling app is the one switched off. Tested for a command of
  the other app and for making, renaming and moving its document, with the calling app on screen, and with it off screen,
  where a person confirms the call.
- **An app's document call refused by a check it had passed**, since an app was switched off or the project closed while it
  looked at the document, says that a replay takes its answer from the entry. A replay would refuse it sooner, often with
  another answer. An app switched off meanwhile whose documents the calling app may change, though not this one's, sets this too when the
  call is refused for another reason. Accepted: telling the two apart needs more code than the case is worth.
- **Left as it is:** a write refused because its document was just moved to the trash. It comes before that command in the
  journal, so a replay runs it. Shown, and the same without the mark.
- **Cost:** 35 bytes on the entry of a write that crossed an archive (613 bytes in the test).

## With the stored project ([#6170](https://github.com/lushly-dev/afd/issues/6170))

A document's access is now decided from the project in the store as well, which another window may have closed or archived.

- **Live, nothing changed.** This window's project is asked first and the stored one after it, and the second can only refuse.
- **The entry holds the last answer.** A check counts as passed only when both let the call in. One the store refused is
  never in `passed`, whatever this window's project said before.
- **A replay believes the entry over both.** A call that was let in runs again, though its project is closed or archived in
  the replay's own store.
- **`replay: 'recorded'` stays on a call the store refused.** `passed` says what let a call in and never what refused it, and the
  other window's change is in no entry of this journal. Without the field, 26 of the new cases failed.
- **One test changed with the mark.** The replay of an app switched off before a person confirmed its call
  (`testing-running.test.ts`, case 3) rewrites a journal to say so. It now takes `passed` out too, since those entries said
  that the app was on.

## With the order of the journal ([#6164](https://github.com/lushly-dev/afd/issues/6164))

That fix makes a change wait for a call it would turn against, or a refused call wait for the change. It landed first, and both
knew of a call's app and project. Now each call has one of the two.

- **The mark, wherever an entry can hold it.** Nothing waits for the call, so an app's slow command on a server's page no
  longer holds up a person who closes the project or switches the app off. #6164's wait for such calls is gone, and so is
  its wait for a closing project on an agent member's call that acts in it.
- **The order, where it cannot.** Over MCP a server journals `scope` alone, and declaring `passed` there would show clients a
  field that none may send. A `layout-*` call, a read that names a project and an agent's own record have no mark either.
- **What a change refuses is ordered**, as #6164 does it, since no mark says what refused a call. The one exception is the
  refused read of a project above, which still waits for no project. It waits for a change to the agent itself: without
  that, a replay let a withdrawn agent read the project. And it waits for a change to who is a member: without that, a replay
  refused it because its person was no member yet.
- **A document's query no longer does both.** It read its project for the order as well as for the mark, so closing or archiving
  the project waited for a slow query or export. Only one over MCP is ordered now. Two older tests used such a query to hold a
  change back, and hold it with a slow layout or a held entry now.
- **A call in a project that was just made waits for the entry that made it.** That entry may wait for a slow read, and a replay
  that ran the call first would find no project. It is noted where the call is let into the project, so one that gets there
  through a document or a view state's id waits too. An earlier version looked for the project in the call's input instead: it
  failed on input nested very deep, missed those calls and held up calls that did not use the project.
- **What waits there, tried rather than read:** every shell command but signing in and out was run in and beside a project whose
  entry was held. A command that acts at its scope waits in the new project even when it names another, since a replay that ran it first
  refuses it. `appearance-get`, `workspace-get` and a command of an app that takes the workspace alone do not wait. A later
  write to any document still follows an earlier one in the journal, and a read of a project any change to one, as before.
- **Added after a review:** a toast shown there, also one that leaves, and an agent's list or dismissal of it. `app-open`,
  `app-close` and `scope-set` while main shows the project. `shell-open`, and an agent's `section-open` on a notice there. A
  call refused before its handler, such as one for an app that is off.
- **Notices and confirmations need no note of their own.** The call that raised one there waits, and a call that reads, archives
  or withdraws it waits for that entry. `account-agent-update` is answered from its entry.
- **A write refused for what a project is now** waits for the entry of that change: one that names the project as it was just
  renamed, and one refused because it was just archived. The second is older.
- **`document-list`** reads the project for the order only when it is asked for a folder.
- **A refusal that names the caller's own project** says "this project" when it was closed to them meanwhile. This is older too.
- **The order of two changes to the workspace's apps** is #6164's alone. This branch had one of its own for each app.
- **Found by testing both at once:** `document-export` over MCP, while its app was switched off, did not replay. A change to an app now
  waits for the `document-*` commands there too.
- **The other gaps this note listed for #6164 are closed by it:** a change of an agent member's access or an experiment's gate, a
  `layout-*` call, a call over MCP, one refused just before a change's entry, a write that waited behind another as its
  project closed, and the list of apps read as one is switched on.
- **Still open:** a call over MCP that only the store refused ([#6170](https://github.com/lushly-dev/afd/issues/6170)). Its entry cannot say
  `replay: 'recorded'`, and a replay lets it through. Shown, and the same without the mark.
- **Also open, and new with this change:** an agent member's `project-get`, `project-summary-get` or `project-review-get` over MCP, refused
  as the project closes. It no longer waits for that change, and its entry cannot say `replay: 'recorded'` either. The wait stays
  out, since it would tell the agent that the project exists.
- **Older, and left:** a document in no project, changed by an agent member that may act, while the agent is withdrawn. A replay
  refuses it. The same happens on the base, where no mark names the workspace.
- **Older, and left:** `setting-get`, `autonomy-get` and `autonomy-list` over MCP while an app is switched off or a project closes.
- **Older, and left to [#6304](https://github.com/lushly-dev/afd/issues/6304):** a call over MCP overtaken while the enforcement gate reads, a
  few reads that nothing marks or orders, a person's document call that gets another code, and a refused call whose change already
  waits for it. Also `document-open`, `document-link-add` or `shell-open` on a document whose own entry is not written yet, in a new
  project or an old one. A review ran about 1,350 cases on an earlier version of this commit and on its base. No case
  that replayed on the base failed there, and at least 40 that fail on the base replayed. Also left:
  `section-open`, `view-state-list` and opening a dialog while main shows a project that was just made.

## Room in the code that loads late

The mark took the kernel's `late` chunk to 229,117 of its 230,000 bytes, too close for the next change. What its commands
repeated is now said once, which made it 225,468 bytes. With the fixes after it, it is 226,436. Nothing answers differently, and no test changed for it.

- **`record-order.ts`** holds what a command says to the journal's order: that it read a record, checked it, wrote it, or was
  refused by it.
- **`closed-object.ts`** makes the JSON Schema of an input that takes the fields it names and no others.
- **Shared parts** hold the traits that one file's commands have in common, such as being a read that ends at once.

Verified on 2026-12-27 on Windows by `packages/kernel/src/scope/stored-checks.test.ts` (28 cases),
`apps/replay-checks.test.ts` (159) and `scope/passed-checks.test.ts`, and the rest of the kernel's suite. With the mark turned off,
100 of those first 187 cases failed. Calls that both fixes concern are in `apps/replay-checks-overlap.test.ts` (80) and
`identity/agent-members.test.ts` (10 new). #6164's own `apps/replay-scope-overlap.test.ts` passes unchanged, with 3 more cases.
