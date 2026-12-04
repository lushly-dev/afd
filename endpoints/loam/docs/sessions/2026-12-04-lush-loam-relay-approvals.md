# Phase 5 follow-up #3571, last part: approvals and views through the hosted relay

- Date: 2026-12-04
- Area: phase 5, bus, copilot and mounted servers; phase 6, the hosted relay
- Pull request: [#4132](https://github.com/lushly-dev/afd/pull/4132)

On a hosted deployment a person can now do two things only the desktop allowed
([phase 6's 8.1](../phases/6-hosts/spec.md#a-persons-approval-and-an-instances-views-3571-amended-2026-12-04)):

- confirm a mounted command that its server holds for a person, for an entry that says
  `approvals = "shell"`. The server's approval token stays in `loam-host`; the page gets a handle that
  works once, for 60 seconds, for that call alone.
- open an instance's `ui://` view, for an entry that says `views = true`.

Neither needs a new deployment key, and an entry that says neither is refused as before. The relay now
also takes an approval token out of every answer it passes back; until now it passed them on and the
browser's kernel dropped them.

For a deployer to know: the instance sees one bearer for the whole team, so `approvals = "shell"` lets
every member who may run the command approve it.

Verified 2026-12-04 on Linux: the units of `loam-kernel`, `loam-host` and `loam-web`, `loam-web`'s size
budget, and the hosted suite on the development profile, the shell in Chromium.
