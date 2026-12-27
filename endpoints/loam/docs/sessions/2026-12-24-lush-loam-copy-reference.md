# Copy a project, a part or a document for an agent

- Date: 2026-12-24
- Area: phase 2's projects
- Pull request: on `lush/loam-copy-reference`, for step 5 of [#5769](https://github.com/lushly-dev/afd/issues/5769)

- **What changed.** `Copy for an agent` copies one line that says what a thing is and holds the call that finds it. It is on a
  project's page, in each of its parts and in a document's tab menu. The palette copies the project, document or app that is open.
- **Who can use it.** Loam's own agent, and an agent connected to Loam on the desktop, since they have these commands already:
  nothing new was added to the kernel. An agent connected to a hosted server finds projects and apps, and no document yet. It gives
  no access to anybody.
- **It is read and copied in the press itself.** A browser refuses the clipboard once the press is over, so the clipboard is asked
  at once, with the line still on its way. The palette's row and the toast hold no name, so neither can say what was open a moment
  ago, or what the person signed in before could read.
- **One way to copy.** All four places ask the shell, which asks the clipboard and then loads the code for the line, so a slow
  load does not lose the press, and one that fails is told of. The first review read a design with three calls, two chunks and
  names kept in rows, and most of its findings were those.
- **Also fixed in the palette.** A row pressed twice in a row with the mouse ran only once. A double-click or two Enters made two
  documents from one row of New. An earlier search that ended last took the place of the rows shown, and an earlier row's failure
  the place of a later one's.
- **Where toasts show.** They covered the message box of the agents' pane, where the line is to be pasted, which the recording
  showed. They now stay beside the pane.
- **Room.** The items of a tab's menu share their markup and one listener, which paid for the new one.
- **Left.** Nothing of [#5769](https://github.com/lushly-dev/afd/issues/5769). Its follow-ups are
  [#5775](https://github.com/lushly-dev/afd/issues/5775), [#5776](https://github.com/lushly-dev/afd/issues/5776) and
  [#5783](https://github.com/lushly-dev/afd/issues/5783).
