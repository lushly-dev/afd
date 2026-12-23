# Engines can ask who is calling

- Date: 2026-12-23
- Area: phase 5, bus, copilot and mounted servers
- Pull request: [#5672](https://github.com/lushly-dev/afd/pull/5672), the first part of
  [#5639](https://github.com/lushly-dev/afd/issues/5639)

- **What changed.** An engine that names `account`, `calling-app` or both in `caller_identity` is sent a private ID
  for the signed-in account and the app that asked, with each command call and task start. A resource subscription
  carries the account alone. An engine that does not name them gets the request it got before, and no ID is made.
- **Consent.** The install screen and the command line say what the engine is told, and an update shows each value
  added or removed. An installed engine is told nothing new until someone agrees to such an update.
- **The ID** is random, one per person and engine, and kept in the workspace's own store under the plugin it was made
  for. Deleting the account deletes it. No command, view, log or
  journal shows it, and the workspace export leaves it out. A read that fails refuses the call as retryable.
- **Views and sandboxed handlers** that set either value themselves are refused, and nothing reaches the engine.
- **Going back to an older Loam.** It cannot read the installed manifest, so it starts with every plugin, mount and
  model provider off. Tests show that its refusal changes no saved file, and that each app, what a
  person set on it and its account ID are there again in the newer Loam. The older one forgets which app was open and
  clears the experiment choices made for a plugin's apps, as it does for any app it no longer lists. Its workspace
  export still includes the IDs.
- **The export's file** is now put together by `workspace-export` and not by the host, which keeps first paint under
  its unchanged limit.
- **Left.** Hosted deployments refuse the key until the relay can send the account, which is the next part. Telling
  an engine that its plugin was removed needs its own go-ahead.
