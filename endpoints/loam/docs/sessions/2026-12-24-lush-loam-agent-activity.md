# See what an agent does while it does it

- Date: 2026-12-24
- Area: phase 5, the bus
- Pull request: on `lush/loam-agent-activity`, for [#5635](https://github.com/lushly-dev/afd/issues/5635)

- **What changed.** `kernel.activity` tells how each call an agent makes goes, as it goes (D255): it started, it goes on as
  a task, it asked the person, it was stopped, it worked or it failed. Loam's own agent, its specialists, agent members
  and agents connected from outside are told the same way.
- **One line per call.** The line keeps its id while the call waits for the person and while a task runs, so a panel changes
  one row and never adds a second.
- **What it says.** The command, its title, the agent, the app, the scope and the one thing the call acts on, by id. It never says
  what the call was given or what it answered.
- **Every line ends.** A question the person answered in another tab, that lapsed or that was withdrawn ends its line too. No
  listener runs inside a gate, so nobody who listens can slow a call down.
- **On an app's page.** An open page hears of its own commands' calls and can point at the thing the agent is on. A mounted
  tool names the input that holds the id with `acts_on`, from manifest version 5.
- **In the conversation.** A call that waits for the person says "Asked you" and one they turned down "Declined"; both said
  "Done". A task handed to a specialist is named in words. A connected server that answers with one of Loam's own codes has
  failed: it can no longer end a specialist's work by saying that it waits.
- **Size.** What a message says is worked out in a chunk that loads with the first listener. The first page stays within its limit
  by a few bytes, so the next change to it will need room made or a higher limit.
- **Checked** by units in the kernel, chrome and manifest packages, and in Chromium with a native page, a view and a
  mounted view.
- **Left.** The panel that shows an outside agent's log. An agent connected to a hosted Loam is not told, since no open page
  sees its calls.
