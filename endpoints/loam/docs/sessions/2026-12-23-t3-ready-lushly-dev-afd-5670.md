# One unreadable plugin no longer turns Loam desktop off

- Date: 2026-12-23
- Area: phase 5, bus, copilot and mounted servers
- Pull request: [#5695](https://github.com/lushly-dev/afd/pull/5695), part 1 of
  [#5670](https://github.com/lushly-dev/afd/issues/5670), which stays open

- **What changed.** When Loam desktop can't read one installed plugin's manifest, it leaves out that plugin alone and
  names it with the reason. The other plugins and the model providers start. Before, everything was turned off.
- **Nothing of the plugin is lost.** Its record, data, keys, experiment choices and open app come back once the
  manifest can be read. Until then its engine is stopped and never run, and a pending token removal waits.
- **An engine that may still run** is said to: Loam checks the supervisor, the login entry and the port, and starts the
  others either way.
- **Still turned off whole:** a damaged or unsafe `desktop-state.json`, and a bundle or manifest that is missing,
  linked or too large.
- **Left.** Part 2 of the issue, and any offer to remove the plugin.

Verified on 2026-12-24 on Linux, Node 26: the desktop's Rust suites, the kernel's and manifest's, and
`desktop/test/unreadable-plugin.test.ts`, which starts the real app with a plugin it can't read and again once it can.
Windows and macOS are checked by a desktop run on the pull request's head before it lands.
