# Menus' own specification, drafted from a job

- Date: 2026-12-14
- Area: every other area
- Pull request: on `lush/loam-menus-spec`, for [#2095](https://github.com/lushly-dev/afd/issues/2095)

Drafted the standalone menus specification that D127 deferred out of phase 4,
[menus/spec.md](../menus/spec.md), starting from one job written as a scenario,
[act-on-a-document-from-its-row](../menus/scenarios/act-on-a-document-from-its-row.scenario.yaml):
an app's actions for its own document in the shell's documents-tree row menu and editor tab menu.
The scenario's steps 3 and 4 assert what `popover-open` answers today
(`OVERLAY_ANCHOR_NOT_FOUND` for an app anchoring in the shell's surface, even while active, then
`OVERLAY_OWNER_INACTIVE`), which is why the popover's `menu` kind cannot serve the job.

The draft proposed DM1 to DM5: `ui.menus` from manifest version 6, one
place `document` for a target in the call's scope, input `{ document }` alone, `menu-list` open to
the agent interface and `menu-run` a human command, and the menus kept as chrome popovers with
`menu-run` a journal wrapper. Two independent reviews (Gemini 4 Neon high, Opus 5.5 high) both
said revise; every finding was taken, and the specification's Review section says what changed. It covers keyboard and
focus, scope and dismissal, with acceptance examples M-1 to M-25, and asks the owner Q1 to Q3
(which phase takes it, a second place, entries that need more input).

The owner approved it the same day, through Trillium, at 19:37:59 UTC on #5197 at `ed705e06`, as
the Factory Orchestrator thread relayed it to this session:
"Approve the #5197 design as a standalone step under #3396. Limit v1 to document actions with no
extra input. Keep implementation separate." That answers Q1 to Q3 as recommended and decides
DM1 to DM5 as D245 to D249, the next free numbers in the decision log (D244 had been taken by
#5195). The specification, the decision log and the status row record it; the implementing step
stays separate, not started and not filed.

Nothing in the code changed: `ui.menus` stays refused at load and the `menu` popover kind is
unchanged. Verified with `afd scenario validate` on the scenario (valid, 2026-12-14). Left: the one
implementing step in the specification's section 13, under #3396.
