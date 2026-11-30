# Phase 5 step 17c1, the copilot's calls on the server

- Date: 2026-11-30
- Area: phase 5, bus, copilot and mounted servers (milestone C)
- Pull request: [#3477](https://github.com/lushly-dev/afd/pull/3477), on `lush/loam-p5-17c-copilot-call`, for [#3389](https://github.com/lushly-dev/afd/issues/3389)

Step 17c was split in two: 17c1 (this one) is section 10.2.4 on the server, `POST <base>api/copilot/call` with the
reserved `copilot` principal, server autonomy and taint for it, its `sntf_*` confirmations in the person's shared
bucket bound to the copilot session, and A6 refused on the server for any agent actor; 17c2 is the browser's routing to
it, the single-confirmation handoff and P6-X1 in Chromium. `kernelMinified`, `lateCopilotMinified` and `lateSettingsMinified` were raised under
D115 for the server half's kernel code.

Verified with the kernel, identity and host suites, `pnpm check` and the budget; the independent trust review
`prepare-pr` asks for, and CI, are recorded in the pull request. Left: 17c2.
