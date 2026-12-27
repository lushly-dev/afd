# Give the agents a pane of the shell's own

- Date: 2026-12-24
- Area: the shell's layout, and phase 5's copilot
- Pull request: on `lush/loam-agents-pane`, for [#5767](https://github.com/lushly-dev/afd/issues/5767)

- **What changed.** Loam's agent, and the log of an agent outside it, are in a pane at the right that belongs to the shell. It
  stays open, and as wide as the person made it, whichever app shows. Before, they were in the open app's bottom panel, and an
  app that has none closed them.
- **Following is back.** The person can have Loam open what each call of an outside agent works in, and the log stays beside it.
- **Mod+Alt+A** opens the pane at the message box, and closes it.
- **One state for the person.** The pane's open state and width are read and written in `loam.layout` for every app, so the
  layout commands, the palette and an agent reach it as they do each other part.
- **Room in first paint.** The pane did not fit, so the compact class's modal drawer, which a wide window never opens, loads
  when it is first needed. First paint is smaller than before the change.
- **Checked** by units in the kernel and the chrome, and in Chromium: over a change of app, a reload and a change of person, in
  each size class, by keyboard and with axe.
- **Left as it was.** An app without a panel still shows the Panel toggle dimmed, saying why, as each part's does.
- **Not kept.** A conversation that was open in the panel starts closed in the pane: the next press of its button opens it.
