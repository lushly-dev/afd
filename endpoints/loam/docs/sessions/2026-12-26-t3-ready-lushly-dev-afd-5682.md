# The person sees which project each outside agent works in

- Date: 2026-12-26
- Area: phase 6, hosts and distribution, and phase 5, the agents' pane
- Pull request: on `t3/ready-lushly-dev-afd-5682`, the second and last part of
  [#5682](https://github.com/lushly-dev/afd/issues/5682)

- **What changed** (D254, [10.8](../phases/6-hosts/spec.md#108-inbound-mcp-and-the-cli-d130-d136-proposed-2026-11-16)).
  The outside agents' tab in the agents' pane has a line for each connected agent, above its calls: its name, the project it
  works in and when it was last used. Two with one name are numbered.
- **`connection-list`** is the command behind it. Only the person runs it, it is not journaled, and it lists only their own
  connections and projects they may enter. A connection's id is in no answer.
- **A connection that has to choose again** stays in the list and says so, so its record is now kept without a project. What
  an agent is answered did not change.
- **`agentName`** moved from the chrome to the kernel's `owner-title`, so the numbers count the names as they are shown.
- **In the pane** of [#5767](https://github.com/lushly-dev/afd/issues/5767), which landed while this was in its pull request.
  The list was first laid out for the low panel, so its room now goes by the window's height, and a gap parts the agents.
- **Size.** No limit is raised.
- **After a reload** an agent is listed again once it calls, as one with no project. Such a record never drops one that
  works.
- **Not here.** The person cannot move an agent, and a call's line does not say which of two agents with one name made it.
