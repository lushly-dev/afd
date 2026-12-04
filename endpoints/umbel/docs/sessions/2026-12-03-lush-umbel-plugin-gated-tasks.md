# A plugin's gated task: manifest version 8

- Date: 2026-12-03
- Area: phase 5, auth and hosted
- Branch: `lush/umbel-plugin-gated-tasks`
- Issue: [#3978](https://github.com/lushly-dev/afd/issues/3978), under the owner's decision D241

Umbel's tasks ask a person since #3990 (D231), but only an embedder's command could ask: manifest
version 5 refused `task` beside a plugin's confirmation or approval. The owner decided on
2026-12-03 that a plugin's gated command may run as a task, through a new manifest version (D241).
The choices are item 4 of the phase 5 specification's
[amendments from D231](../phases/5-auth-hosted/spec.md#amendments-from-d231-asking-a-person-in-a-task).

- **Manifest version 8** (`src/plugins/manifest/v8.rs`, `schemas/plugin-manifest.v8.json` with two
  examples). `task = "optional"` is admitted beside `confirm_prompt` or `approval = "required" |
  "non-human"`. Versions 5 to 7 keep refusing it, now naming version 8. `required` stays refused
  beside a gate, as do `confirm = "require-human"`, `person`, `authority_prompt`, a mounted tool and
  a component command.
- **A store that keeps no input.** AFD refuses a gated task command on a server whose task store
  keeps no input. At seal the host asks the task store its hosted surfaces serve
  (`keeps_input`); where it keeps none, as a shared deployment's PostgreSQL `@state` does, the loader
  registers such a command with `task` `never` on every surface (`CommandDecl::served_task`): it
  runs inline, and the host starts. This is why only `optional` is admitted. The registry is
  shared by every server, so a store supplied later to one server is not seen; AFD refuses that
  server.
- **Confirmation mode.** A compiled plugin's own definition may not carry a confirmation mode:
  the loader refuses it, since `host-verified` would gate, and ask in a task, what the manifest
  does not declare.
- **Pipelines.** A gated step counts as never a task (`CommandDecl::step_task`), so a pipeline
  never becomes a task through one; the seal's refusal says so.

Tests: `tests/it/manifest_v8.rs` (the parse rules, versions 5 to 7 naming version 8, the schema
agreeing with the host, the examples, a single deployment registering the declared task, the
pipeline refusal, a definition's own confirmation mode refused); `tests/it/deployment.rs` (a shared
deployment seals with the gated plugin task registered as never a task, PostgreSQL only); `tests/it/tasks/input.rs` (a compiled plugin's confirmation asked in its task
and answered on the other host, a decline, an approval refused at once and kept); and
`src/shared/tasks/tests.rs` (a gated plugin command served inline builds a server on a `tasks` 1.0
store, where its declared task is refused).

Not covered here: the shared deployment's test runs only with PostgreSQL, which this machine
lacks; a task store supplied after seal that keeps no input still makes AFD refuse that
server, which [#4050](https://github.com/lushly-dev/afd/issues/4050) tracks; the todo plugin and
the `tasks-accept` and `tasks-decline` cases on Umbel are the next change, since CI refuses a
plugin and the host in one pull request.
