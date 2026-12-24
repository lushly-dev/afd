# Loam uses the target project's autonomy rule

- Date: 2026-12-24
- Area: phase 5, bus, copilot and mounted servers
- Pull request: [#5777](https://github.com/lushly-dev/afd/pull/5777), on `t3/loam-target-project-rule`

An agent's shell command meets the autonomy rule of each project it acts on beside the rule of the scope it is called
in, and the strictest applies ([phase 5's 6.1](../phases/5-copilot/spec.md#61-before-every-call)). It is the same for
Loam's own agent and for one connected from outside.

- **What it acts on** is worked out in the lazy chunk that checks such a command before any question: from the project
  or record its input names, the documents a link list answers with, and the few commands that act on the workspace or
  on every project.
- **A project Loam cannot work out** makes the call ask, and the card says so.
- **The card names the projects** the call acts on, and the workspace when it is one of the places. Two long names each
  keep their start and end.
- **The card is bound to them.** A record that moves while its question waits is asked about again, and the answer to
  the old card runs nothing.
- **The call's scope alone decides** for `project-list` and for any other command that names no project or record. No
  question comes before an agent's reads of its own mode and questions, the person's view, toasts and notices, and the
  reads the journal leaves out, such as `event-list`.

Verified on 2026-12-24 on Linux by `packages/kernel/src/copilot/target-rule.test.ts`, which also lists every shell
command with an input field that names a project or a record and says how each is treated (the builder's `app-` commands
apart, whose drafts are a person's), and by `late/tasks.test.ts` and `late/shell-preflight.test.ts` beside it. The hosted
server runs the same code and was not run for this. No size limit is raised.
