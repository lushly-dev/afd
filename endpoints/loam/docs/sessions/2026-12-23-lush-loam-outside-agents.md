# An agent outside Loam reaches the connected apps too

- Date: 2026-12-23
- Area: phase 6, the desktop's inbound endpoint
- Pull request: [#5770](https://github.com/lushly-dev/afd/pull/5770), the second part of
  [#5633](https://github.com/lushly-dev/afd/issues/5633)

- **What changed.** An agent connected to Loam lists and calls the commands of the apps connected to it (D252): the same
  set Loam's own agent reaches, under the same rules, confirmations, labels and journal. It connects once, to Loam.
- **What the list leaves out:** an app that is refused or that the workspace has disabled, and, when the client names a
  scope, one that cannot open there. A client that names none is still listed an app that opens only in projects, since
  most clients cannot send `_meta` with a list.
- **How an app is described.** As it is to Loam's own agent: one nobody vouches for in the deployer's words, never its
  own; any other in its own, said to be its own.
- **An app nobody trusted asks an outside agent on every call its labels do not vouch for,** whatever the person's rules
  say, also when an app inside Loam calls it for that agent. Loam cannot see what that agent has read, so taint never
  marks it.
- **Whose question it is.** One an outside agent's call raises is that client's alone, by the name its session gave, also
  when an app inside Loam raised it while it ran a command for that agent. No other client can read it or be given its
  answer, and once the person confirms, the call runs again as the app's. Clients that give no name share theirs, since
  Loam cannot tell them apart.
- **Long commands** run through `task-start`, `task-get`, `task-list` and `task-cancel`, now served there. A caller reads
  only the tasks it started.
- **A reply an app hands to a writer that sees nothing else** (phase 5's 7.3) is withheld from an outside agent, from a
  finished task and from a confirmed call too.
- **`use-loam`** says how connected apps, tasks and that refusal work, and how a client that cannot set `_meta` names a
  project: in the `meta` argument of `afd-call`, `afd-batch`, `afd-pipe` or `afd-discover`.
- **Room in the first load.** Joined with what landed on `main` meanwhile, it was 31 bytes over its limit in the merge
  queue. A few messages in it are shorter, the notice that Loam is open in another tab among them, and say the same.
- **Left.** Such a client's direct call of a command still runs in the workspace, never in a project
  ([#5682](https://github.com/lushly-dev/afd/issues/5682)). That was already so for Loam's own commands.
