# A connected app says that a command is for people only (#6402)

- Date: 2026-12-29
- Area: phase 1, connected apps; phase 5, bus, copilot and mounted servers
- Pull request: the one that adds this file, on `lush/loam-people-only`

An app's page could offer "Approve" to the person only by hiding it from agents in the deployment, which a trusted
app or one line of settings could undo. A tool in the manifest now takes `people_only = true`. No agent can run the
command, and neither can another app, whatever else is opened. Loam offers it to no agent, and its search and lists of
commands leave it out for them. Its name can still be read in a few records. D276 has the rule, and phase 1's
[7.4](../phases/1-app-contract/spec.md#74-exposure-and-trust) the detail.

What proves a person did it: Loam can't see a press inside an app's page, and the page's script can call a command by
itself. So Loam asks in its own dialog each time the page calls one, and only a person's press there answers. The
journal's entry names the app's page and the question that was answered. A press in the shell's search is already the person's.

A Loam from before this key refuses the whole manifest, so nothing opens there. This was measured with the build of
`main` from before the change: `MANIFEST_UNKNOWN_KEY` at `mount.tools[0].people_only`, for versions 1 to 6. An older
desktop installs the package, since its Rust check reads no unknown key of a tool, and then its page refuses the app.

Checked with `people-only.test.ts` (the whole kernel with a trusted app: its page, its shell, each agent route, each
spelling, and a replay), `version-five.test.ts` and the desktop's `plugin_validate_tests.rs`, which answer the same
cases from `people-only-cases.json`, `connected-documents.test.ts` and the relay's `decide.test.ts`. Most rules' tests
were seen to fail with the rule taken out. Two were not, and cannot be: the mounted call and the start of a task each
check once more that a person is behind the call, after the gate in front of them has refused everyone else. No size limit
changes.

Two reviews of the first version found that a stored yes answered a later call, that search and `app-command-list` showed
the command to an agent, that a command its server runs only as a task failed after a yes in the inbox, and that a
misspelled entry kept nothing and told nobody. Each is fixed, with a test seen to fail first. A replay of a question a page
raised in the inbox needed a fix too: it now raises the question again, so the answer finds it.

Both reviewers read the fixed version too, and one approved it. The other found that a page heard of a run that outlasted
its question's ten minutes as running and as expired at once, and that the question had no room for the longest command
names. Both are fixed, each with a test.

What is left: on a hosted Loam the server takes the page's word for whether an agent is asking, as it does for every
command. A check there that a person answered needs a record the server makes itself.
