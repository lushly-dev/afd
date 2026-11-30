# Phase 5 step 17c2, browser copilot routing, single-confirmation handoff and P6-X1

- Date: 2026-11-30
- Area: phase 5, bus, copilot and mounted servers (milestone C)
- Pull request: [#3546](https://github.com/lushly-dev/afd/pull/3546), on `t3/loam-copilot-hostmodule`, closing [#3389](https://github.com/lushly-dev/afd/issues/3389)

Step 17c2 completes section 10.2.5 (`P5-C6`'s browser rows, A5 replay parity with `hostedRoutingVersion: 3`, and `P6-X1`
end-to-end in Chromium on one `loam-host dev` process): browser copilot routing for the 13 `COPILOT_ROUTED_COMMANDS`
through `POST <base>api/copilot/call`, deferred single-confirmation `RAISED` handoff with scope/input/refresh
verification, server `sntf_*` withdrawal on turn stop and `run-stop`, cross-tab wakeup, approval health accounting, and
zero secret leaks across storage, logs, journal, and rendered DOM/shadow roots/frames. `lateCopilotMinified` and
`lateHostedMinified` were raised under D115 on 2026-11-30 UTC; first paint and `kernelMinified` stayed within their
existing ceilings.

Verified with the kernel, identity, host, web unit, bundle budget, and hosted Chromium (`P6-X1`) suites plus
multi-model independent review (`Gemini 4 Neon` and `GPT-6.2 Astra`); full `pnpm verify` and CI are recorded in the
pull request. Left: step 18 (milestone C exit check and phase 5 exit, [#3390](https://github.com/lushly-dev/afd/issues/3390)).
