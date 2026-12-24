# One check opens a connected app's commands to agents

- Date: 2026-12-23
- Area: phase 5, bus, copilot and mounted servers
- Pull request: [#5691](https://github.com/lushly-dev/afd/pull/5691), the first part of
  [#5633](https://github.com/lushly-dev/afd/issues/5633)

- **What changed.** A connected app can be trusted (D251): by `trusted = true` on its deployment entry, or by an owner's
  switch under Settings, Autonomy, Trusted apps. Agents can then use every command the app's manifest lists. Reading,
  making and editing run, even when they cost money. Deleting, sending something out, and a change nobody describes ask
  the person first. An app nobody trusted keeps the rules it had.
- **An agent cannot turn it on.** The switch writes `workspace-app-set`, which every agent is refused, and a plugin's
  manifest has no key for it.
- **Results are still marked as content.** What a trusted app returns no longer makes the session's other calls ask. The
  sources are still recorded, so turning trust off makes them count again at once, for a session that read them before
  too.
- **One new manifest key,** `sends` on a `[[mount.tools]]` entry, version 5: `external` alone cannot say whether a tool
  sends something to someone or only uses an outside service to do its own work, such as making a picture.
- **`act` for a whole app does not let it send.** Only a rule that names the command does.
- **On a hosted deployment** the relay reads the server's own record of the app for each request, so a page cannot claim
  an app is trusted.
- **Checked** by units in the manifest, deployment, kernel (`apps/trusted-app.test.ts` holds the rules, the prompt that
  asks for a delete included), relay and chrome packages, and in Chromium against a real AFD server
  (`web/test/mounted/trusted.test.ts`): the switch opens the app, a make runs, a delete asks, and turning it off closes it.
- **Left.** Serving a trusted app's commands to outside agents through Loam's MCP endpoint, the second part. A change
  of trust reaches other open tabs at their next load, as `enabled` does. Limits on spending are
  [#5671](https://github.com/lushly-dev/afd/issues/5671).
