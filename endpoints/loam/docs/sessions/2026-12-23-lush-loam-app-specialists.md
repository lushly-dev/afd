# Each trusted app has a specialist

- Date: 2026-12-23
- Area: phase 5, the copilot's specialists
- Pull request: on `lush/loam-app-specialists`, for [#5634](https://github.com/lushly-dev/afd/issues/5634)

- **What changed.** Loam's agent can hand a whole task in a connected app to a specialist (D253). A trusted app has one
  with every command it opens to agents, or the ones its manifest declares under `[[agents]]`, from manifest version 5.
  An app nobody trusted has none. Taking trust away, or turning the app off, removes them at once and stops one that is
  working or waiting on the person, whose question is withdrawn.
- **The list of 128 tools.** Once it is over, whole apps give way to their specialists, the largest first. An app gives
  way only when its own specialists can run every command of it, so a narrow one hides nothing.
- **Limits.** They rise for a turn and for a specialist, so that a whole task fits. A specialist's output was held to
  what one model request may write, which would have stopped a long task early; it is now held to what the turn may write.
- **In the conversation.** Each call a specialist makes shows as it starts and as it ends, sent by Loam's side and never by
  the runtime's. It names the command, not what went in or came out. The runtime cannot draw or change such a line.
- **Tasks.** A specialist with a command that runs as a task is given `task-start`, `task-get` and `task-cancel` too.
- **What the agent is told:** to give a specialist a whole task with every id and fact it needs, to finish in one app
  before the next, and to call a listed command itself for a single step.
- **Checked** by units in the manifest, deployment, desktop and kernel packages, and in Chromium
  (`web/test/mounted/trusted.test.ts`). `apps/specialists.test.ts` holds a whole
  delegated turn: it reads, edits, shows each call and asks before it deletes.
- **Left.** Two specialists never work at once. An app with more than 124 commands should declare its own specialists,
  since Loam's gets the first 124.
