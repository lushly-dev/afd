# Open what a connected app holds in a tab

- Date: 2026-12-27
- Area: phase 2's documents, and connected apps
- Pull request: on `lush/loam-document-tabs`, for step 2 of [#6078](https://github.com/lushly-dev/afd/issues/6078), on
  top of step 1

- **What changed.** A press on a document that a connected app keeps sent the person to the app, not to the document. It now
  opens in a tab, like a note, with the app's own page for that document. Where the app has none, the tab shows what Loam knows.
  Where it cannot be shown, the tab says why and what to do. The rules are in
  [the documents specification's 2.3](../phases/2-documents/spec.md#23-documents-a-connected-app-keeps), and D270 says why.
- **What an app does for it.** It names the command that shows one document, `[ui.documents.open]` in its manifest, and its server
  names a page on that command, as MCP Apps has it. [The guide](../guides/app-kinds.md) has the steps.
- **Two parts, kept apart.** `document-open` is about the tab. It reads Loam's record alone, so it answers, undoes and replays
  without the app. `kernel.documentPage` is about what the tab shows. It is no command: only a person's window that shows the tab
  asks for it. So no agent can make Loam run an app's command by opening a document, and ten restored tabs start no pages.
- **One slot, two places.** The app's page in the rail had its limits, its checks and its end inside `shell-open`. They are now
  `mounted-slot.ts`, which `shell-open` and a document's tab both use, so a page in a tab has the same rules and no copy of them.
  A test holds a page's call that needs a person's yes to the same card.
- **One check, wherever it matters.** Whether a project may be read, and whether an app is on, are asked with step 1's own `mayRead` and
  `isOn`, from the store. Two reviews found that only the person was looked at again after the app had answered, so what another
  window had closed or turned off meanwhile was still shown, and an open page went on. The same function now runs before the app is
  asked, after its answers, and before each call, read and watch of an open page. It looks at access before anything else.
- **On the newer base.** Who may see a project's documents is now what the shared store says (#6170), whose entry a tool's name is
  counts (#6172), and a command that waited moves no other person's screen (#6171). So the check reads the project through the
  documents check that every document command uses. A page in a project that another window archived goes on reading and changes
  nothing. The command that shows a document is found as the one that lists them is, by its exact name first. A look that waited
  for its chunk asks nothing in the name of whoever signed in meanwhile.
- **What is typed in a page.** The reviews also found it lost in two ways. Ten other tabs in its group dropped the page as they drop
  an old editor; it no longer counts among them. Going to another project removed the page before it could answer; it now has the
  500 ms it has when its tab closes. The page still goes then: keeping it would need the editor to hold two projects' tabs at once.
- **A page that stays.** While the app is not connected its page stays, under a line that says so, so nothing typed there is lost.
  It ends when the app is turned off or removed, when the document has gone, or when another person signs in.
- **What the tab says of a failure** goes through one queue, so a page that did not start is not said over "turned off", and each
  failure is said, not only the first. The tab holds its content from the start, so one closed before it showed anything leaves
  no listener behind. Only Loam itself may say that an app is not connected, whatever code the app answers with.
- **Journals of step 1 alone do not replay** where they hold `{ app }` or `DOCUMENT_GONE`. No release has step 1 without step 2.
- **Focus.** The page takes some time to start, and focus that was in the tab went to the window when its words went. A line says
  that the document opens, keeps focus meanwhile, and hands it to the page.
- **The journal.** What the command answered would have been kept, as any call's answer is. It keeps now that the call ran and how it
  ended, with its code. An identical call that the page makes while Loam's own runs is kept the same way.
- **A fault that was there before.** A replayed `document-open` that also switched project answered without the switch, for any type
  of document, since only a live call noted it. Both now read it from the state.
- **`DOCUMENT_GONE` is gone**, and with it the refusals that led to a toast at a document's address. The tab says all of it.
- **Size.** The tab is a chunk of its own, `connected-document`, 10,078 bytes with a new limit of 10,580. No other limit changes.
- **Left.** An open page is not told when somebody else has changed its document. Loam does not know whether a page has unsaved work,
  so its tab closes without asking. Making, renaming and removing such a document from the project comes in a later step.
