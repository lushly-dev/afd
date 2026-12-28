# List what a connected app holds in its project

- Date: 2026-12-25
- Area: phase 2's documents, and connected apps
- Pull request: on `lush/loam-connected-documents`, for step 1 of [#6078](https://github.com/lushly-dev/afd/issues/6078)

- **What changed.** A connected app's work was only on the app's own page. Its manifest can now declare a document type and name
  its own command that lists what it holds in a project, and Loam lists that in the project: the panel, the hub, the project's
  page and search. The rules are in [the documents specification's 2.3](../phases/2-documents/spec.md#23-documents-a-connected-app-keeps),
  and D263 says why.
- **The app keeps the document.** A record holds the app's id for it, its title and its time. `document-sync` asks the app and
  makes the records say the same. The app's answer is journaled as a nested query, so a replay makes the same records from it.
- **When a page asks.** Once the app connects, when a person opens a project or comes back to the window, and after the app's own
  changes. The code that decides is loaded only when an app that lists documents has connected.
- **A wrong answer changes nothing**, and the app's `notices` say what was wrong. One that is not whole marks nothing as gone.
- **After the reviews.** Three reviews found faults around the wait for the app, in who is trusted, and in what a page does.
  - Loam looks again once an answer comes: at the project, at the app, and at each record another window may have written since.
  - A replay takes what the call itself recorded and decides nothing again, so nothing depends on the order the journal is in.
  - A title is marked as its app's word on every read. The writer `mount:<instance>` says so by itself, so it holds with the app off.
  - The journal keeps what was read of an answer, and none of the app's other fields.
  - A notice belongs to one person and one project.
- **After the last review.** A newer answer can change nothing and still make an older one out of date, so each window notes which
  answer it used last. What an app was not asked because it dropped is remembered until it connects. A tag write sends only the
  tags, so it no longer puts back a title another window has changed. A person's yes covers the apps their card named, and no other.
  One rule says what a plain read is, for the manifest, for an agent's call and for the ask itself.
- **One answer, one write.** An answer and the note that it was used are written in one batch, so a store that fails leaves neither
  half an answer nor an answer without its note. What an app holds comes back out of the trash at every ask, whoever put it there.
- **Two windows and one journal.** Two windows that write the same document at the same moment can leave a journal that does not
  replay, since the last to write is not the last to be recorded. It is so for every document, connected or not.
- **Between windows.** An ask reads the project's record from the store just before it writes, so only a window that closes the
  project within that write is missed. Every other call about a document reads it there too, since
  [#6170](https://github.com/lushly-dev/afd/issues/6170).
- **What a row does.** It opens the app in that project, until step 2 gives it a tab. One the app no longer has says so, and can go
  in the trash. With the app not connected, the rows stay and say so.
- **In the panel's one list** ([D264](../decisions.md)) it is a row among the others, by name or date with its type's icon. A person
  can put it in a folder, by its menu or by dragging, since Loam's record alone holds that. Its menu offers no Rename, no Open
  beside and no Move to a project, which Loam would refuse.
- **After the review of the whole change.** It found eleven things, most of them around one rule that had been kept in part: an answer
  is used whole or not at all, and only as things stand when it is written.
  - The last look came before the ids were worked out and the records read, so an archive in between was not seen. Everything is now
    ready before the look, and only the write comes after it. It also looks at the connection, and at whether the command still only
    reads: Loam registers each command anew when an app connects, so the one it asked with must be the one still there.
  - An answer about two types is one answer: what is wrong with either refuses both.
  - A manifest could say of `clip-list` that it only reads and of `clip_list` that it sends. Discovery took them as one tool and the
    check as two. What any spelling says against the tool now holds.
  - A replay reads the recorded answers themselves, so it no longer needs the command to be registered.
  - An app that dropped with nobody connecting it again left its rows looking connected. An ask that cannot reach it now says so.
  - What another window had stored was in the lists read next, but not in those that showed, nor in the search.
  - An outside agent was sent to a person about an app that had failed and could not answer. It is refused at once.
- **After the second review of the whole change.** Three of its nine findings were one fault: something decided when a call was
  queued was used when it ran.
  - One question, `mayAsk`, now covers the project, the app being on and connected, a trusted app or a card for an outside agent,
    and the command only reading. It is asked right before an app is asked and right before the write, on what the store then says.
    Which apps a call covers is fixed when it is checked.
  - A refused ask made the lists and the search read again, with the members this window knew before. It now tells nobody anything.
  - A store that failed after the write failed the call. What only freshens the window is now best effort.
  - An earlier connection's late answer took away the notice of the one after it. A notice now belongs to one connection.
  - What this window had last seen was kept as a checksum that ignored half of some characters. It is now compared as text.
  - A reconnection during an ask about the project in front made two more asks. It makes one.
- **The app's page.** It read the notices once, so one about an unreachable app stayed after the app had answered. An ask that
  changes them now has the page read them again.
- **How far behind Loam may be.** D263 said half a minute with the window in front. Nothing asks by itself there, and nothing was
  meant to: 30 seconds is only the least time between two asks that nothing else calls for. The words are corrected.
- **After the review of those fixes.** Six more, each where the store said something this window did not know.
  - An app the store has no record of, that the deployment no longer lists, or that is another app or server there, counted as on and
    trusted by this window's copy. It is now off.
  - A record emptied from the trash as its answer was written left half an answer there. The whole answer is now unused.
  - An agent's card is made from the same question, on the store's project and apps. So there is none for a project that is closed
    or archived there, and one that is off is not named, nor covered by the yes. It is read once, and a read that fails refuses the call.
  - A replay takes the refusal an agent got before any card as it was, and finds out nothing again.
  - An ask that starts covers one that was to follow, so a reconnection leaves no third.
- **An app that drops while a list is first read.** The panel and the list listened for that only once they had been told how the apps
  stand, so its rows could go on looking connected. They now listen from before they ask.
- **After its project closed or its app was turned off,** a replay takes the call's own word that both were open
  ([#5933](https://github.com/lushly-dev/afd/issues/5933)). The look after the app's answer reads how things stand and marks nothing.
- **New** failed wherever a connected app was deployed, since it asked each app's port for what it can create and a connected app has
  none. It now passes connected apps by.
- **Moved onto [#6170](https://github.com/lushly-dev/afd/issues/6170) and [#6172](https://github.com/lushly-dev/afd/issues/6172).** Both
  reached `main` after this was written, and each had a rule that this change also had.
  - **Whose an entry is.** This change let an entry stand for a tool however it was spelled, for trust as well. #6172 leaves a tool
    closed unless its exact name is listed. #6172's rule stands, unchanged. An entry by any spelling still counts against a tool, so
    `sends = true` on `picture-list` holds for a server's `Picture_List`. The list command is found by any spelling for a person's
    page, but an outside agent's ask then needs a person's yes. A manifest that spells a tool two ways is no longer refused: it can
    open nothing by it.
  - **Whose project it is.** This change read the project's record from the store by itself. It now asks by #6170's own check, which
    reads this window's copy and then the store's. The refusals that name an app, for making or moving a document, came before
    the store was read, so they told a person of an app in a project closed to them. The project is now decided first.
  - **Notices.** `app-get` and `app-instance-list` went on saying what was wrong with an app's list in a project another window had
    closed. They now say nothing of it.
  - **Replays.** A call the store refused says so in its entry, and a replay takes the refusal from there.
- **After the review of that.** It found one fault that ran the wrong tool, and three smaller ones.
  - A server may have both `picture-list` and `Picture_List`, which a manifest names apart. Loam ran whichever the server named
    first. It now runs the one spelled as the manifest names it, whatever the order.
  - An agent that made or imported a document in a project another window had closed heard of the app first. It now hears of the
    project first, as a person does.
  - A sync refused because its project closed meanwhile still named the app in its details. It no longer does.
  - A deployment that closes the list command to agents stopped an agent's own call of it, and not its sync. Both are now refused
    alike, as the review's follow-up decided on 2026-12-27.
- **Somebody else signed in meanwhile** ([#6171](https://github.com/lushly-dev/afd/issues/6171)). The first document of such an app
  that a page opens waits for the code that opens it. In a project already open, that wait put the app over the screen of whoever
  had signed in since. The open now asks once more whether its person is still here, and nothing after that waits.
- **Room.** On the new base `late-documents` was 376 bytes over its limit. What a boot runs to delete old trash moved out of it,
  to `documents/trash-expire.ts`, which only a boot with trash to delete loads. `late-editor` was 13 bytes over, so
  closing a document's tabs now uses the function that keeps the others. No limit was raised.
- **Left.** Tabs for these documents, and making, renaming and removing one from the project. The manifest already takes the commands
  for the last three, and checks them. `document-sync` tells the event bus of no document it adds or changes.
