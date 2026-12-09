# Phase 7 step 16, automations

- Date: 2026-12-08
- Area: phase 7, builder
- Pull request: [#4719](https://github.com/lushly-dev/afd/pull/4719), issue [#4707](https://github.com/lushly-dev/afd/issues/4707), epic [#4314](https://github.com/lushly-dev/afd/issues/4314)

13.2's automations (`kernel/src/automations/`): `automation-option-list`, `-create`, `-list` and
`-delete`, the internal `automation-claim`, `-settle` and `-run-list`, and the executor, which
runs the shell's person's automations as `automation:<id>` at `act` only, one event at a time
under a 120-second lease, with `interrupted` and `missed` runs, five failures turning one off with
a notice, revoked versions passed over, and its own runs' events never claimed. A run is `RunV1`
kind `automation` in `run-list` and `run-get`. An artifact's event maps constants only (Q14 (b)).
On the hosted lane `app-event-append` is the server's internal command, so a publish lands in the
server's `app_event` stream, and the automation commands are the server's too; a deployer's
module's `callAs` refuses all seven. The settings' Automations entry (its own chunk) lists,
composes and deletes them. `p7-events` is registered and `automation-runs` passes. The decisions,
deviations, trust review and what was not built are in spec 14.18.

Verified on Hero (Windows) on 2026-12-08: the kernel's suite (with `store.test.ts`,
`automations.test.ts` and `hosted.test.ts` under `kernel/src/automations/`), the host's, the
chrome's and the web units, `web/test/browser/automations.test.ts` and the settings and autonomy
browser files whose tree lists gained Automations, and the budget.

Found while building: a disposed kernel's executor kept the Web Lock, so the next kernel on the
profile never ran; it now stops and releases the lock on dispose. Four more agent tools pushed the
shell's `app-create` out of an agent's 128 on `p7-base`; the automation names now come last, and
the follow-up row in the specification holds what that costs.

Sizes: two new rows at their measurement plus at most about 2%, `automationsMinified` (32,618, ceiling
32,700) and `automationsSectionMinified` (4,326, ceiling 4,415). The wiring moved into the automations' own chunk; measured with step 13 merged, `late` is
204,996, raised from 204,830 to 205,100 (under 200 bytes over). `settings` is 55,113 of 55,770.

Left: three rows in the specification's follow-ups: the agent tool cap, command-level autonomy
rows for an artifact's action on the hosted lane, and per-record provenance of an
artifact-triggered call's writes.
