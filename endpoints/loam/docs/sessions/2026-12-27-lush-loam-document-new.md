# Make and change what a connected app holds from the project

- Date: 2026-12-27
- Area: phase 2's documents, and connected apps
- Pull request: on `lush/loam-document-new`, for step 3 of [#6078](https://github.com/lushly-dev/afd/issues/6078), on
  top of step 2

- **What changed.** A document that a connected app keeps can now be made with New, renamed, put in the trash and brought back,
  all from the project. Before, a person had to go to the app for each. An agent does the same by the same `document-*` commands.
  The rules are in [the documents specification's 2.3](../phases/2-documents/spec.md#23-documents-a-connected-app-keeps), and D271
  says why.
- **What an app does for it.** Its type names a command for each change, and the kinds it makes, with a name and an icon for each.
  [The guide](../guides/app-kinds.md) has the steps. Loam reads what the app's server says of a command too, and runs none that
  sends something out, needs approval at the server, or deletes where it should not.
- **New has a second list.** A type with several kinds, or a type of Loam's own with several templates, is one line with an arrow.
  Its list opens beside the first. In a narrow window it takes the first one's place, with `Back` as its first line. The second
  list is a menu of its own in its own shadow root, since `violet-menu` has none inside another. A browser gives focus back only
  as the outermost of two popovers closes, so the list does that itself.
- **The app goes first.** Loam runs its own checks, then the app's command, and writes only what the app said it did. A refusal
  changes nothing, and is shown in the app's words, as text.
- **An answer that never came.** Loam keeps that it asked, for ten minutes from the last press that got no answer. Choosing the
  same thing again sends the same key to an app that takes one, and any other app is first asked what it holds. So one press that
  got lost makes no second document. The person is told that Loam does not know, not that it failed. What came of the first press
  stays open until something says so: a second one that is refused, by the app or by Loam, leaves the note as it was. Loam notes
  which documents it knew before it asked, and tells the lost one by that and by its title. Without the title, a document that a
  colleague had made in the app meanwhile was opened as the person's own. Two made in the same millisecond had looked like one
  when only the time was compared.
- **When the note ends.** A document that a list has shown is still given back once, with `It is open now.`, since the page itself
  asks for a list right after an answer got lost. One that somebody has renamed, trashed or restored through Loam is no longer the
  lost one, and the next press makes another. One renamed in its app within the ten minutes is still given back, since the app
  may have given it that name as it made it.
- **An agent learns from the list only what it may ask for.** The second press of an agent had Loam read the app's list, also
  where that list is closed to agents or asks a person first, and gave the agent a document of that title that it could not have
  listed. Loam reads it now only where the agent's own call would run at once. Otherwise it says that it does not know, before any
  person is asked, and has the agent ask its person to look. A person's own press looks as before.
- **What a session has read.** Such a session's create always has a card, which names what it read. Loam then goes by the rule of
  the agent's own calls: the same app's words, labelled by part, leave a read of its list alone, and any other app's do not. Not
  looking at the session at all would give the agent a document that its own call asks a person for. A test holds all three.
- **A press that still runs is not a lost one.** The note is written before the app is asked, so an agent that came second was told
  that the app never said. It waits for its turn now. The note goes again where the store fails before the app is asked.
- **Who asked is looked at last.** Loam read its note after it had checked who was signed in, so a list could be asked for in the
  name of somebody who had left. The check comes after the note now, with nothing between it and the app.
- **A store that fails once the app has answered.** Loam said that it had asked nobody. It says now what the app did, or that it
  does not know.
- **A slow answer.** After a second a line says that the app is waited for. A person who has pressed anything since is told where
  the document is, and nothing opens, closes or takes focus. The same holds for one who has signed out or gone to another project.
- **On the newer base.** Whether a project is open to somebody is what the shared store says now (#6170), so each change reads it
  there before anything of the app, its types or the document: before a card, before the app is asked, before its answer is
  written, and before a refusal is said. Who may no longer see the project is told so and nothing more, in the call's metadata
  too. New offers nothing of a project that another window closed. The command for a change is the one of the very name that the
  type gives (#6172), and one that sends something out is refused in an app that is not trusted too. A list that the deployment
  closes to the page stays closed: only the four changes run on the registry that holds every command.
- **Tabs of somebody else.** A trash or a move that waited closed the document's tabs of whoever had signed in meanwhile, Loam's
  own documents too. It is refused now, with nothing changed (#6171). A connected app has done its part by then, so there the
  record follows and the tabs stay.
- **Trash and Delete.** `Move to trash` is there only where the app can bring the document back, and runs at once. Where it
  cannot, the menu says `Delete`, and a question comes first. An agent's delete always asks a person, for a trusted app too.
- **An agent has one common way.** Loam's command asks wherever the agent's own call of the app's command would, by the same
  check, so no agent goes round a question by taking the other command. One review found that it could: a trash with a `restore`
  ran at once, though the app marks its command as destructive. The next found that Loam's command asked for an app whose
  `labels` are `per-part`, where the app's own does not. A third found that an outside agent's own call of a command that a
  trusted app's manifest does not list ran at once, where Loam's asked and gave an untrue reason. Both ask by one function now,
  which also says why, so this can only ask more than before.
- **One title.** The title asked for is cleaned as a list's titles are, once, before the app is sent it. Without that, a title
  with a space at its end never matched the one that the app then listed, and a lost answer led to a second document.
- **Asked again after the last wait.** The list of types and New ask the store whether the project is still open once the part
  that knows connected apps has loaded, and not before it. New asks it in every project, once, also where no connected app opens.
- **A store that fails.** What Loam says then is marked as the other answers are, so a replay says the same.
- **A suggested delete.** Where somebody has set the command to be suggested only, the suggestion had left out what the delete
  needs and could not be run. It carries that now, and says that it deletes for good. The refusal that the agent gets names both,
  so a replay offers the same with the app gone.
- **One question for an agent.** It is asked on Loam's own command, and names the app. The app's command does not ask again. What
  the card says of the app is in the journal with the question, so a replay asks the same with the app gone.
- **The journal.** The call's own answer is kept, and a replay writes the same record from it with the app gone. Of what the app
  answered only the id and the outcome are kept. A journal from before this change replays as it did: those calls were refused,
  and are again.
- **Two windows.** A lock by document, and one by what is made, hold among the windows that share a store, so the same thing asked
  in both is done once. A browser opens Loam in one tab at a time, so the kernel's tests cover this and the page's do not.
- **An app that stopped** after Loam had started looked ready to New and to the menus, while its rows said that it was not
  connected. All of them go by one state now. While an app is still connecting, New says that it is not connected.
- **Long names.** A line in New wraps, and why it cannot be chosen is on a line of its own under the name. The second list is
  measured before it opens, and takes the first one's place where it would not fit beside it.
- **A hosted server** reaches no connected app. It refuses these calls from an outside agent at once, asks nobody, and says to do
  it in Loam or in the app.
- **An order that broke, and was put right.** A wrapper that waited one step before every rename let a move sent right after it go
  first. Nothing waits there now, and an older test holds it.
- **Size.** No limit changes. What the lines of New, its second list, the dialog for a rename or a delete, and the changes in a
  tab's menu need loads on first use. What hands a change to its app is in `late-documents`, beside Loam's own commands, and what
  New and the list of types ask of a connected app is in its own chunk, since `late` is almost full. The registry that an app's
  own command runs on is built by the code that makes the call, not in the first page. `late` had no room left on the newer
  base. What reads a confirmation for the copilot's panel is a part of its own now (`late/confirmation-cards.ts`), loaded with
  the first card. The one rule made of the app's and Loam's own is worked out beside the other rules, in `late-settings`.
- **Left.** An app that takes no key, and lists what it made by another title or more than ten minutes later, can still get a
  second document. Two new ones of one title in such an app, one of them somebody else's, cannot be told apart. Loam does not ask
  an open page about unsaved work before a trash or a delete. Such an app still has its place in the rail.
