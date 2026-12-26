# Let an app made in the builder run in a project

- Date: 2026-12-25
- Area: phase 7, builder
- Pull request: on `lush/loam-builder-projects`, for [#5776](https://github.com/lushly-dev/afd/issues/5776)

- **What changed.** An app made in the builder ran at the workspace alone, so what it saved was outside every project, even when
  its person made it in one. A new app now runs in both places, and its documents are made in the project its person is in.
- **An app made before is as it was.** Its manifest says no level, and nothing in Loam adds one. Its maker can ask for projects.
  Nothing is moved then: what it kept is there when it is opened outside a project, and it starts empty in each project. The
  check, the publish confirmation and the install review say so in one or two sentences.
- **Why it is not copied into a project.** What the app kept is one person's, and a project is several people's. Copying it needs
  the person to choose what goes where, and two copies then drift apart. Opening the app outside a project is there already.
- **What an app in a project cannot reach.** `level: 'workspace'` let any app widen a call to the workspace, and events with no
  project were shown to an app in one. Both are closed for an app made in the builder.
- **Old journals.** `app-create` writes the starter files itself, so a replay of an old one would have made a different draft.
  It now answers the levels it declared, and a recorded answer with none is replayed with the old starter.
- **Left.** An app's own store is still one person's (phase 7's 3.7), so only its documents are for the others on a project.
- **What its review changed.** An app here had one worker for every scope, so what it held in memory in one project was there in
  the next; it has one for each now, the three used last kept. Its place in its events is one project's.
- **What it opened.** In a project such an app was told of its own open messages and dialogs from outside it, and of the
  questions it had asked there. It is told now only of those of the project it is in.
- **A version that is no longer the one in use.** One place says whether an installed app may go on: its calls, its store and its
  events all ask it, whoever ended it: an update, a removal, a revocation, or another window. It goes by the install, not the
  version's number, so the same version installed again in another window ends the one here. A version that was replaced and
  still shows goes when it is revoked, whichever one is installed.
- **What a person typed stays where they typed it.** An open view, or a console with something typed in it, stays under a bar
  until its person opens the installed version, and what the console runs meanwhile is refused. A console with nothing typed is
  made again at once. An earlier try carried what was typed into the new version's form. It needed a rule for each kind of field
  and still lost or misplaced some of it, so it was taken out.
- **A preview runs outside every project.** For a while it ran in the project its person was in. The kernel looks commands up
  by name in many places, and a preview has the names of the installed app, so each place needed a rule of its own. It is as it
  was before this work, and says that the app can be tried in a project once it is published.
- **A preview's call that needs a confirmation is refused.** Confirming an agent's call of a preview ran the installed app's
  command of that name, or nothing when none was installed. It was so before this work. A person's run on the stage asks nothing.
- **Two more were so before this work and are left:** a preview's call is counted and shown as the installed app's, and a preview
  reads and sets the installed app's selection. Both need a call that carries what it is, which is [#6167](https://github.com/lushly-dev/afd/issues/6167).
- **An old port ends only its own app.** One of a deleted app closed a new app of the same name.
- **A revocation is said once for all.** A version replaced in another window and then revoked was revoked for its port and only
  replaced for its commands and its place in main.
- **A console keeps what was typed** when its commands cannot be read, or the command it was typed for changed or is gone.
- **Two of these were so before this work.** The same version installed again in another window left the old one working, and an
  old version could still use its store in a second window. What an app was told of its open messages was not at fault then: one
  made in the builder ran nowhere but outside projects.
- **What a person is told of where a version runs** compares with the version they have installed, is no fault to undo, and is
  compared again as they publish, install or approve, so they are asked again if it changed meanwhile. A publish refused for
  that is refused until it says so: `levelsChanged: true`, or `false` when it no longer changes, and the refusal names which.
  A publish says what its own window showed, since another may have checked the draft again. An offer to the team is compared
  with one version for the warning and for the files, worked out when an owner opens it. The approval names that version, so a
  review left open while another owner answered closes and is read again, even when the levels are alike: its files were
  compared with another version. If that read fails, nothing is left to approve.
- **Apps that ship with Loam are as they were.** One that runs in both places has one worker or module for all of them.

Verified on 2026-12-26 and 2026-12-27 on Windows by `app-levels.test.ts`, `app-levels-told.test.ts`, `app-scopes.test.ts`
and `preview-calls.test.ts` in `packages/kernel/src/builder/`, the unit suites of the kernel, console, chrome, web, CLI
and manifest packages and, in Chromium, `packages/web/test/browser/apps/` without its guide test and
`packages/web/test/hosted/builder-team.test.ts`. No page size limit is raised.
