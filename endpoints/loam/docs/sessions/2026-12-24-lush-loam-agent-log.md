# Show what an outside agent does, beside the copilot

- Date: 2026-12-24
- Area: phase 5, the copilot's panel
- Pull request: on `lush/loam-agent-log`, for [#5745](https://github.com/lushly-dev/afd/issues/5745)

- **What changed.** On the desktop the panel has two tabs: the copilot, and what agents outside Loam do. Each of their calls is
  one line in plain words, changed in place from its start to its end, so a person who drives their work from such an agent
  sees it in Loam as it happens.
- **It comes forward by itself** when an agent starts to work, and never takes the panel from a person who writes to the
  copilot. The tab still says that a call waits.
- **Questions are answered on the line,** with the same card and the same rule as in the copilot's conversation.
- **The desktop's host** now says when it serves no outside agents (`inbound_reply` answers `null`), so the panel has tabs only
  where they mean something.
- **Fixed on the way.** The note that no model is set up was taken away with an app's own panel when that app closed.
- **Room for a question.** At the panel's first height the tabs left a question of the copilot's no height, so it could not be
  seen or pressed. The desktop suite on Linux found it. A question that waits keeps its room now, and a low panel scrolls.
- **Room in the first load.** `main` was at its limit, and new chunk names took this over it by a byte. Two styles nothing used
  are gone. The first-paint test now keeps the empty page open until it has asked for the `late` chunk, which it raced before.
- **Checked** by units in the chrome and web packages, a Rust test of the host's answer, and in Chromium with a connected
  app, in three themes, by keyboard and with axe.
- **Reviewed** by two models from different makers, who found that the card used a server's words for the question, that focus
  was lost as a question ended, that two calls that ended alike were heard once, and that the newest call could be out of view.
  All are fixed, each with a test.
- **Left.** The panel belongs to the open app, so an app without one hides both tabs.
  [#5767](https://github.com/lushly-dev/afd/issues/5767) gives them a pane of the shell's own at the side, with following: opening
  the app an agent works in would close the log until then. A line names what it acts on by id, since nothing gives it a name yet.
