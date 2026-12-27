# A command that waited moves no other person's screen (#6171)

- Date: 2026-12-27
- Area: phase 3, identity
- Pull request: on `t3/ready-lushly-dev-afd-6171`, closes [#6171](https://github.com/lushly-dev/afd/issues/6171)

`document-open` checked its person as it started, read the document from the store, then moved main. Someone who
signed in during that read had their app, project and address changed to the ones the person before them chose.

One check, `ScopeRuntime.left`, now answers `SESSION_CHANGED` when the call's person is no longer the one signed in, or
the shell is not settled for them. It is asked after a command's reads and before its first move:

- `applyScopeChange`, for every change of scope a command makes: `scope-set`, and a `project-archive` that waited its turn.
- `document-open`, which now reads the editor's tabs before it moves anything. It read them after, so a refusal there
  left a move that a replay, answering the refusal from its entry, would not repeat. An app's right to open one is
  asked after that read, since the person may have gone to another app by then.
- Every `editor-*` command. Tab ids repeat per person, so `editor-close` could close the next person's tab.
- An agent's `section-open` at an inbox row, and each command `shell-open` runs. It calls their handlers directly, so
  the kernel's own checks never saw them. A refused `shell-open` also keeps the next person's mounted view.

Two more waits had the same gap. A personal record read for a person who left is not handed to the next one. An experiment's unload no longer closes the next person's app,
overlays or tabs.

Left as it is: a person who leaves during the first read of a project's editor leaves its empty record registered, which
`view-state-list` names and a replay does not. Nothing on the screen follows it.

`main` left 12 bytes of the `late` chunk's 230,000. To stay under it with no raise, `applyScopeChange` reads
the workspace once, and `shell-open` lost its own copy of the refusal and a parameter nothing passed. The chunk is now
at 229,992 bytes, so the next change to it needs room made or an approved amendment.

Verified on 2026-12-27 by `kernel/src/identity/screen-moves.test.ts`, which holds the store inside each command, signs
another person in and lets go, and by cases beside `shell-open`, the personal store and the experiment host. Each was
seen failing without its check.
