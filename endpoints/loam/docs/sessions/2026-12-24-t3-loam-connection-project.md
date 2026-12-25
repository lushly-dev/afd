# An outside agent says once which project it works in

- Date: 2026-12-24
- Area: phase 6, hosts and distribution
- Pull request: [#5786](https://github.com/lushly-dev/afd/pull/5786), the first part of
  [#5682](https://github.com/lushly-dev/afd/issues/5682), on `t3/ready-lushly-dev-afd-5682`

- **What changed** (D254, [10.8](../phases/6-hosts/spec.md#108-inbound-mcp-and-the-cli-d130-d136-proposed-2026-11-16)).
  An agent connected to the desktop's inbound endpoint sets its project with `connection-project-set`, and its later
  calls on that connection run there, also over a client that cannot send `_meta`. A call that names its own scope runs
  in that scope, for that call alone.
- **A connection has an id of its own.** `Mcp-Session-Id` is now a random id, then the client's name, so two windows of
  one tool hold two projects. The name still decides the actor. A session with the name alone still runs, in the
  workspace.
- **Loam refuses when it does not know the project:** after a reload or a restart, once the person may no longer enter
  it, or after a choice that was refused. The refusal says that the call did not run and names the command to run. A batch
  or a pipe that holds a choice is refused before any step runs.
- **The refusals of a call's scope** name a step an outside agent can take. `scope-set`
  moves the person's own screen, so none names it.
- **Size.** No limit is raised. The rules for an outside agent moved from the `late` chunk to the `inbound` chunk
  (`inbound/rules.ts`), which leaves `late` 1,361 bytes of room where it had 115. `web/scripts/narrow-inbound.mjs` leaves
  library code Loam never runs out of the `inbound` chunks: AFD's bootstrap tools and a re-export in `yaml`. It fails the
  build if either module changes shape.
- **`late/tasks.test.ts`** gained two tests of the task commands' refusals, for the blocks
  [#5782](https://github.com/lushly-dev/afd/pull/5782) made them share.
- **Verified** on 2026-12-24 on Linux: the kernel and web suites, the Rust host's units, and the size budget. The desktop
  WebDriver suite runs in CI: its new case has a client that never sends `_meta` choose, work, reload and choose again.
- **Left:** the person sees each connected agent's project, after
  [#5745](https://github.com/lushly-dev/afd/issues/5745).
