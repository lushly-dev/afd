# Phase 5 step 17b, the hosted copilot's model route

- Date: 2026-11-30
- Area: phase 5, bus, copilot and mounted servers (milestone C)
- Pull request: [#3450](https://github.com/lushly-dev/afd/pull/3450), on `lush/loam-p5-17b-copilot-model`, for [#3389](https://github.com/lushly-dev/afd/issues/3389)

The second of step 17's three parts (section 10.2.3 and the model half of 10.2.5, P5-C5), on step 17a's
`HostModule` seam: the host's own copilot module at the reserved `api/copilot`, with `POST <base>api/copilot/model`
forwarding a checked body to the deployment's provider through the server's key, streaming the answer back with the
key redacted, and the browser's hosted model transport. The `copilotCall` port that step 17c's routing uses is wired
here, so first paint is measured once before D115 ends; both fit the ceilings `main` holds, so no row is raised.

Verified with the host and web suites, `pnpm check` (the pre-push gate), the budget on the merged tree, CI, and the
independent trust review `prepare-pr` asks for (recorded in the pull request). Left: 17c.
