# AFD epic audit, 2026-12-13

**On December 13, all 36 closed epics had zero open direct children. All 16 open epics had work remaining.**
The audit found outdated blockers, two stale claims and three breaking Controls changes that
needed a release plan. One closed epic had an open grandchild. Python parity
[#4427](https://github.com/lushly-dev/afd/issues/4427) follows [#1747](https://github.com/lushly-dev/afd/issues/1747) under
[#1732](https://github.com/lushly-dev/afd/issues/1732). It had a live claim. No epic needed to close or reopen.

This is a snapshot of [main at `25fd7dd5`](https://github.com/lushly-dev/afd/tree/25fd7dd5542871fb16f8f0ee1544bd1f6dcd75fa)
and GitHub on 2026-12-13. Use the [feature index](../features/README.md) and the linked plans for
current progress. The results below supersede the original tracker proposals later in this report.

## Violet Elements follow-up on 2026-12-14 UTC

The owner requested a separate next-major epic for Violet Elements. GitHub confirms that
[Epic #5130](https://github.com/lushly-dev/afd/issues/5130) has exactly three children,
[#4977](https://github.com/lushly-dev/afd/issues/4977), [#4979](https://github.com/lushly-dev/afd/issues/4979)
and [#4980](https://github.com/lushly-dev/afd/issues/4980). Each names #5130 as its parent
and carries `breaking` and `status:planned`. [#4978](https://github.com/lushly-dev/afd/issues/4978)
remains under [Controls #3741](https://github.com/lushly-dev/afd/issues/3741).

[PR #5141](https://github.com/lushly-dev/afd/pull/5141) merged into `main` as
[`df2a17e`](https://github.com/lushly-dev/afd/commit/df2a17e9a5a408c55808ca0d0a94ac151b78fa17),
registering #5130 for `violet-elements` in the [registry](../../scripts/release/major-windows.json).
After the merge, `issue-labels.mjs dispatch --json` held all three issues because the window
is closed. All five label checks passed. This accounts for all 39 original proposals,
with 31 applied across 28 issues and eight skipped. The 52-epic inventory below predates #5130.

## Owner assignment at 03:13 UTC on 2026-12-14

After the owner authorized assignment, GitHub confirmed that [#3829](https://github.com/lushly-dev/afd/issues/3829)
is assigned to Falkicon and `needs:decision` replaced `needs:approach`. The issue remains deferred
under [#3396](https://github.com/lushly-dev/afd/issues/3396) pending a decision on joining hosted workspaces from Loam Desktop.
At that point 28 of 39 proposals had been applied across 25 issues, with eight skipped and three
Violet changes still awaiting their epic.

## Changes applied at 01:17 UTC on 2026-12-14

The factory manager applied 27 of 39 proposals through the foreman gateway, affecting 24 issues.
An independent GitHub read confirmed all 17 final label sets and both directions of all 10 new links.
No claims, assignments, issue states, bodies or release settings changed in this pass.

| Result | Issues |
| --- | --- |
| Labels updated | [#875](https://github.com/lushly-dev/afd/issues/875), [#1208](https://github.com/lushly-dev/afd/issues/1208), [#2101](https://github.com/lushly-dev/afd/issues/2101), [#2214](https://github.com/lushly-dev/afd/issues/2214), [#2451](https://github.com/lushly-dev/afd/issues/2451), [#2774](https://github.com/lushly-dev/afd/issues/2774), [#3104](https://github.com/lushly-dev/afd/issues/3104), [#3371](https://github.com/lushly-dev/afd/issues/3371), [#3850](https://github.com/lushly-dev/afd/issues/3850), [#4107](https://github.com/lushly-dev/afd/issues/4107), [#4185](https://github.com/lushly-dev/afd/issues/4185), [#4875](https://github.com/lushly-dev/afd/issues/4875), [#4975](https://github.com/lushly-dev/afd/issues/4975), [#4978](https://github.com/lushly-dev/afd/issues/4978), [#5067](https://github.com/lushly-dev/afd/issues/5067), [#5092](https://github.com/lushly-dev/afd/issues/5092), [#5103](https://github.com/lushly-dev/afd/issues/5103) |
| Attached to Loam [#3396](https://github.com/lushly-dev/afd/issues/3396) | [#858](https://github.com/lushly-dev/afd/issues/858), [#3371](https://github.com/lushly-dev/afd/issues/3371), [#4185](https://github.com/lushly-dev/afd/issues/4185), [#4461](https://github.com/lushly-dev/afd/issues/4461), [#4668](https://github.com/lushly-dev/afd/issues/4668) |
| Attached to Umbel [#4913](https://github.com/lushly-dev/afd/issues/4913) | [#4735](https://github.com/lushly-dev/afd/issues/4735), [#5067](https://github.com/lushly-dev/afd/issues/5067) |
| Attached to Loam OS [#2595](https://github.com/lushly-dev/afd/issues/2595) | [#4571](https://github.com/lushly-dev/afd/issues/4571) |
| Attached to Software Factory [#1549](https://github.com/lushly-dev/afd/issues/1549) | [#1637](https://github.com/lushly-dev/afd/issues/1637), [#4506](https://github.com/lushly-dev/afd/issues/4506) |

Eight proposals were skipped. [#4925](https://github.com/lushly-dev/afd/issues/4925) and [#4972](https://github.com/lushly-dev/afd/issues/4972) closed before application. Active claims on
[#3607](https://github.com/lushly-dev/afd/issues/3607), [#4944](https://github.com/lushly-dev/afd/issues/4944), [#4954](https://github.com/lushly-dev/afd/issues/4954) and [#4993](https://github.com/lushly-dev/afd/issues/4993) were left intact. [#4499](https://github.com/lushly-dev/afd/issues/4499) is still open with a duplicate label
and a [reference to #4284](https://github.com/lushly-dev/afd/issues/4499#issuecomment-7476506131).
The failing macOS job for [#5023](https://github.com/lushly-dev/afd/issues/5023) passed on the [next scheduled run](https://github.com/lushly-dev/afd/actions/runs/49177608493).
The [workflow closed the report](https://github.com/lushly-dev/afd/issues/5023#issuecomment-7684572126) when the full run passed.

Four changes were blocked at this point. [#3829](https://github.com/lushly-dev/afd/issues/3829) needed the
[owner assignment](#owner-assignment-at-0313-utc-on-2026-12-14) approved later. Keep [#4977](https://github.com/lushly-dev/afd/issues/4977), [#4979](https://github.com/lushly-dev/afd/issues/4979) and [#4980](https://github.com/lushly-dev/afd/issues/4980) under
Controls [#3741](https://github.com/lushly-dev/afd/issues/3741) in triage until a dedicated `violet-elements` next-major epic is registered.

The label check across 209 open issues at 01:18 UTC found zero violations. Four issues in the
audit remained untriaged ([#4977](https://github.com/lushly-dev/afd/issues/4977), [#4979](https://github.com/lushly-dev/afd/issues/4979), [#4980](https://github.com/lushly-dev/afd/issues/4980) and [#5023](https://github.com/lushly-dev/afd/issues/5023)). A fifth, [#5110](https://github.com/lushly-dev/afd/issues/5110), arrived after the
snapshot and was outside this handoff. It subsequently closed.

## Follow-up at 01:10 UTC on 2026-12-14

The tables below preserve the 22:44 UTC audit. Two proposals expired before application.
Skip the label change for [#4925](https://github.com/lushly-dev/afd/issues/4925), completed in
[PR #5100](https://github.com/lushly-dev/afd/pull/5100), and the parent link for
[#4972](https://github.com/lushly-dev/afd/issues/4972), also completed.

Umbel [#4696](https://github.com/lushly-dev/afd/issues/4696) reopened under
[#4913](https://github.com/lushly-dev/afd/issues/4913) after the [Windows shutdown failure recurred with diagnostics](https://github.com/lushly-dev/afd/issues/4696#issuecomment-7683508271).
That satisfied the reopening condition recorded below. The owner [retired #4012](https://github.com/lushly-dev/afd/issues/4012#issuecomment-7683138658)
as unplanned. Factory Gateway [#5085](https://github.com/lushly-dev/afd/issues/5085) closed as completed.

## What the audit covered

The following counts and issue states describe the original snapshot. Later changes appear above.

- Read all 2,282 AFD issues, including 212 open at 22:44 UTC. Compared GitHub’s Epic type with an independent
  title search. The 52 typed epics include [Verified Recovery](../features/complete/verified-recovery/STATUS.md)
  ([#2424](https://github.com/lushly-dev/afd/issues/2424)), which has no title prefix. No title-only epic was missing the type.
- Verified both directions of all 1,104 direct sub-issue links, with repository names included.
  GitHub records 988 children as completed, 16 as not planned, two as duplicates and 98 as open.
  Six of the 98 open children are epics themselves. A parent’s count includes its child epics once.
  Following the parent chain of every open AFD issue found two more descendants,
  [#4012](https://github.com/lushly-dev/afd/issues/4012) under [#3472](https://github.com/lushly-dev/afd/issues/3472) and [#4427](https://github.com/lushly-dev/afd/issues/4427) under [#1747](https://github.com/lushly-dev/afd/issues/1747).
  That brings the total to 100 distinct open AFD issues beneath epics. The closed child of [#1387](https://github.com/lushly-dev/afd/issues/1387) numbered
  [lushly#3105](https://github.com/lushly-dev/lushly/issues/3105) is distinct from AFD [#3105](https://github.com/lushly-dev/afd/issues/3105).
  AFD [#4029](https://github.com/lushly-dev/afd/issues/4029) belongs to [lushly#3369](https://github.com/lushly-dev/lushly/issues/3369).
- Read the open plans, deferral reasons and closing evidence for discrepancies. Every open epic
  has a working plan link and the expected type and status. No parent exceeds 100 children.
  This verifies tracking and recorded delivery. It does not rerun each historical acceptance suite.
- The repository label inventory matched. `issue-labels.mjs check --json` exited 0 with zero
  violations and nine untriaged issues. `dispatch --json` returned 15, starting with [#4012](https://github.com/lushly-dev/afd/issues/4012), [#4100](https://github.com/lushly-dev/afd/issues/4100)
  and [#4206](https://github.com/lushly-dev/afd/issues/4206). No P0s. P1s [#5040](https://github.com/lushly-dev/afd/issues/5040), [#5059](https://github.com/lushly-dev/afd/issues/5059) and [#5085](https://github.com/lushly-dev/afd/issues/5085) were already claimed. All proposals below
  are standard priority. `triage-gate-decisions.mjs check --json` found no contradicted or due
  decisions. Both parked issues stayed parked.

## Open epics at 22:44 UTC on 2026-12-13

| Epic and plan | Open / direct children | What remains or changed |
| --- | ---: | --- |
| [#1541](https://github.com/lushly-dev/afd/issues/1541) [Loam](../../endpoints/loam/docs/STATUS.md) | 24 / 91 | Phases 0–7 exited. Keep phase work under the relevant open child epic and general work under [#3396](https://github.com/lushly-dev/afd/issues/3396). The collaboration service still needs its specification. |
| [#3082](https://github.com/lushly-dev/afd/issues/3082) [Loam identity](../../endpoints/loam/docs/phases/3-identity/spec.md) | 3 / 12 | [#2773](https://github.com/lushly-dev/afd/issues/2773) needs the collaboration service. [#2775](https://github.com/lushly-dev/afd/issues/2775) needs Umbel W5. D173’s hold on [#2774](https://github.com/lushly-dev/afd/issues/2774) has lifted. |
| [#3396](https://github.com/lushly-dev/afd/issues/3396) [Loam area](../../endpoints/loam/docs/STATUS.md) | 10 / 69 | [#4861](https://github.com/lushly-dev/afd/issues/4861) shipped locally in [PR #5070](https://github.com/lushly-dev/afd/pull/5070). Hosted relay [#5068](https://github.com/lushly-dev/afd/issues/5068) remains. The epic body still names closed phase epics [#1544](https://github.com/lushly-dev/afd/issues/1544) and [#1545](https://github.com/lushly-dev/afd/issues/1545) as filing targets. |
| [#4986](https://github.com/lushly-dev/afd/issues/4986) [Loam guides](../../endpoints/loam/docs/phases/8-guides/spec.md) | 1 / 7 | Six prerequisites merged. The exit check and both newcomer trials remain under [#4993](https://github.com/lushly-dev/afd/issues/4993). |
| [#1546](https://github.com/lushly-dev/afd/issues/1546) [Umbel](../../endpoints/umbel/docs/STATUS.md) | 10 / 88 | Phases 0–6 exited. Keep new non-phase work under [#4913](https://github.com/lushly-dev/afd/issues/4913). [#4544](https://github.com/lushly-dev/afd/issues/4544) still needs [#4543](https://github.com/lushly-dev/afd/issues/4543) and [#4546](https://github.com/lushly-dev/afd/issues/4546) still needs [#4540](https://github.com/lushly-dev/afd/issues/4540). |
| [#4913](https://github.com/lushly-dev/afd/issues/4913) [Umbel area](../../endpoints/umbel/docs/STATUS.md) | 3 / 6 | Backup behaviour [#4251](https://github.com/lushly-dev/afd/issues/4251) follows D270. Sync timing [#4854](https://github.com/lushly-dev/afd/issues/4854) and hardening [#4872](https://github.com/lushly-dev/afd/issues/4872) remain. |
| [#4914](https://github.com/lushly-dev/afd/issues/4914) [Umbel distribution](../../endpoints/umbel/docs/phases/7-distribution-guides/spec.md) | 3 / 12 | Guide [#4923](https://github.com/lushly-dev/afd/issues/4923) merged in [PR #5087](https://github.com/lushly-dev/afd/pull/5087). [#4925](https://github.com/lushly-dev/afd/issues/4925) has [PR #5100](https://github.com/lushly-dev/afd/pull/5100). Keep [#4926](https://github.com/lushly-dev/afd/issues/4926) and [#4927](https://github.com/lushly-dev/afd/issues/4927) gated on the exit evidence and maintainer release actions. |
| [#1549](https://github.com/lushly-dev/afd/issues/1549) [Software Factory](../features/active/software-factory/STATUS.md) | 10 / 68 | Phase 1 exited. Concurrency, remote cells and recovery work continue. Keep [#4933](https://github.com/lushly-dev/afd/issues/4933) deferred for the blind sample and [#4953](https://github.com/lushly-dev/afd/issues/4953) for 2026-12-23. |
| [#1550](https://github.com/lushly-dev/afd/issues/1550) [Factory Gateway](../features/active/factory-gateway/STATUS.md) | 5 / 54 | G0–G2 landed. [PR #5066](https://github.com/lushly-dev/afd/pull/5066) covered AFD’s part of G3 only. [#3471](https://github.com/lushly-dev/afd/issues/3471) requires Lushly changes, deployment and live verification before G4 [#3472](https://github.com/lushly-dev/afd/issues/3472). The G2 amendment [#4365](https://github.com/lushly-dev/afd/issues/4365) has its own exit. |
| [#2595](https://github.com/lushly-dev/afd/issues/2595) [Loam OS](../features/active/loam-os/STATUS.md) | 7 / 57 | The image re-pin and M2 steps 1–2 landed. Step 3 can start. Steps 4–7 retain dependencies. [#4277](https://github.com/lushly-dev/afd/issues/4277) awaits M3 and [#4468](https://github.com/lushly-dev/afd/issues/4468) awaits a Podman deployment. |
| [#3473](https://github.com/lushly-dev/afd/issues/3473) [Mail](../features/active/mail/STATUS.md) | 5 / 36 | B7 [#4203](https://github.com/lushly-dev/afd/issues/4203) needs the fixed-build rerun. The owner narrowed [#2002](https://github.com/lushly-dev/afd/issues/2002) to C1/C3 after B7. [#5092](https://github.com/lushly-dev/afd/issues/5092) covers quota assumptions. [#4107](https://github.com/lushly-dev/afd/issues/4107) is unblocked. [#2006](https://github.com/lushly-dev/afd/issues/2006) still needs a connected Umbel. |
| [#3629](https://github.com/lushly-dev/afd/issues/3629) [Hosted Violet](../features/active/hosted-violet/STATUS.md) | 2 / 19 | Deployment proof [#3632](https://github.com/lushly-dev/afd/issues/3632) needs an operator. [#3930](https://github.com/lushly-dev/afd/issues/3930) stays deferred pending a second use or an inconsistent export. Print [#3635](https://github.com/lushly-dev/afd/issues/3635) was deliberately detached. |
| [#3741](https://github.com/lushly-dev/afd/issues/3741) [Controls](../features/active/controls/STATUS.md) | 6 / 15 | C and D merged in [PR #5001](https://github.com/lushly-dev/afd/pull/5001) and [PR #5079](https://github.com/lushly-dev/afd/pull/5079). The remaining work is [#4623](https://github.com/lushly-dev/afd/issues/4623), [#4977](https://github.com/lushly-dev/afd/issues/4977)–[#4980](https://github.com/lushly-dev/afd/issues/4980) and [#5084](https://github.com/lushly-dev/afd/issues/5084). |
| [#3847](https://github.com/lushly-dev/afd/issues/3847) [Local Trunk](../features/active/local-trunk/STATUS.md) | 1 / 3 | Job 02 merged in [PR #5021](https://github.com/lushly-dev/afd/pull/5021). Job 03 can run in temporary repositories. The cutover holds do not block that job. |
| [#4215](https://github.com/lushly-dev/afd/issues/4215) [Public AFD server](../features/proposed/public-afd-server/public-afd-server.proposal.md) | 1 / 2 | The owner parked the epic and [#4374](https://github.com/lushly-dev/afd/issues/4374). Keep both as found. |
| [#4446](https://github.com/lushly-dev/afd/issues/4446) [Next major for afd-npm](../../scripts/release/major-windows.json) | 7 / 7 | All seven children are planned and labelled `breaking`. The closed window correctly keeps them out of dispatch. |

## Why 18 children closed without a completion at the time of the audit

The closing comments account for all 18. GitHub codes only two as duplicates. Several more were
superseded and closed as `not planned`. Every replacement cited below is closed as completed.

| Disposition | Issues and evidence |
| --- | --- |
| Duplicate | [#2777](https://github.com/lushly-dev/afd/issues/2777) repeated the resource provider work in [#2265](https://github.com/lushly-dev/afd/issues/2265). Mail [#3708](https://github.com/lushly-dev/afd/issues/3708) repeated the fuller F7e specification in [#3709](https://github.com/lushly-dev/afd/issues/3709). |
| Replaced or split | Controls [#2488](https://github.com/lushly-dev/afd/issues/2488) and [#2489](https://github.com/lushly-dev/afd/issues/2489) cover [#2275](https://github.com/lushly-dev/afd/issues/2275). The idempotency ports in [#2676](https://github.com/lushly-dev/afd/issues/2676) shipped separately under [#2955](https://github.com/lushly-dev/afd/issues/2955), [#2956](https://github.com/lushly-dev/afd/issues/2956) and [#2957](https://github.com/lushly-dev/afd/issues/2957). |
| Covered elsewhere | Umbel [#4393](https://github.com/lushly-dev/afd/issues/4393) repeated [#4455](https://github.com/lushly-dev/afd/issues/4455). Factory [#3486](https://github.com/lushly-dev/afd/issues/3486) and [#3527](https://github.com/lushly-dev/afd/issues/3527) were covered by [#3498](https://github.com/lushly-dev/afd/issues/3498) and [#3515](https://github.com/lushly-dev/afd/issues/3515) respectively. Loam OS [#3262](https://github.com/lushly-dev/afd/issues/3262) covered the remaining restart case from [#3475](https://github.com/lushly-dev/afd/issues/3475). |
| Scope ended at v1 | The owner closed Ideas [#2012](https://github.com/lushly-dev/afd/issues/2012), [#2013](https://github.com/lushly-dev/afd/issues/2013), [#2014](https://github.com/lushly-dev/afd/issues/2014) and [#2015](https://github.com/lushly-dev/afd/issues/2015) after adopting the daily loop. The [archive](../features/complete/ideas/STATUS.md) records the boundary. |
| Design decisions | Specimen keeps its neutral viewer ([#1491](https://github.com/lushly-dev/afd/issues/1491)). Loam retains the current persona form ([#3105](https://github.com/lushly-dev/afd/issues/3105)) and uses the mounted app’s view for canvas input ([#4862](https://github.com/lushly-dev/afd/issues/4862)). |
| Operations decisions | The merge queue covers the advance case in [#4945](https://github.com/lushly-dev/afd/issues/4945). The owner chose to retire the Lushly push in [#4806](https://github.com/lushly-dev/afd/issues/4806). Umbel [#4696](https://github.com/lushly-dev/afd/issues/4696) needs a new slow-exit diagnostic before reopening. |

## Original tracker proposals at 22:44 UTC on 2026-12-13

These tables record the evidence for the handoff. Check the [application results](#changes-applied-at-0117-utc-on-2026-12-14)
before acting on any remaining item.

### Actions supported by merged work

The [triage rules](../../.claude/skills/triage-issues/SKILL.md) reserve changes for the coordinator.
The 24 proposed label sets below passed `issue-labels.mjs check --labels … --author …` with
assignment checked. Scores are scope, ambiguity, consequence and weakness of verification, each
from 0 to 2. For planned rows replace any `status:triage` or `status:deferred` with
`status:planned`, remove obsolete `blocked` and add the listed execution profile.
Preserve all other labels and assignments unless specified.

| Issue | Profile and scores | Evidence and additional action |
| --- | --- | --- |
| [#3850](https://github.com/lushly-dev/afd/issues/3850) | deep 2221 | [#3849](https://github.com/lushly-dev/afd/issues/3849) landed in [PR #5021](https://github.com/lushly-dev/afd/pull/5021). Add `needs:approach` for culprit isolation and safe revert. |
| [#4875](https://github.com/lushly-dev/afd/issues/4875) | integrative 2121 | [#4874](https://github.com/lushly-dev/afd/issues/4874) landed in [PR #5009](https://github.com/lushly-dev/afd/pull/5009). Keep [#4876](https://github.com/lushly-dev/afd/issues/4876)–[#4879](https://github.com/lushly-dev/afd/issues/4879) deferred in [plan order](../features/active/loam-os/m2.plan.md#steps). |
| [#4107](https://github.com/lushly-dev/afd/issues/4107) | integrative 2111 | N6 [#4218](https://github.com/lushly-dev/afd/issues/4218) merged in [PR #4247](https://github.com/lushly-dev/afd/pull/4247). Add `risk:medium` for the multi-account preview and held call. |
| [#1208](https://github.com/lushly-dev/afd/issues/1208) | integrative 2211 | Umbel phase 2 and Loam phase 5 exited. Add `needs:approach` and `risk:medium` for the headless mount. |
| [#2101](https://github.com/lushly-dev/afd/issues/2101) | bounded 1101 | The hosted development profile exists. The [local test](../../endpoints/loam/packages/web/test/browser/autonomy.test.ts) still substitutes the provider answer. |
| [#2774](https://github.com/lushly-dev/afd/issues/2774) | integrative 1221 | [D173’s hold lifted](../../endpoints/loam/docs/STATUS.md#the-frozen-hosted-lane). Add `needs:approach` and `risk:high` for the avatar policy. |
| [#875](https://github.com/lushly-dev/afd/issues/875) | bounded 1101 | [Loam CI](../../.github/workflows/loam.yml) now has scheduled and manual runs. Remove `needs:decision` and retain the owner’s assignment. Run the longer walk without changing CI policy. |
| [#3371](https://github.com/lushly-dev/afd/issues/3371) | integrative 1212 | [PR #3350](https://github.com/lushly-dev/afd/pull/3350) landed. Keep `needs:approach` and add `needs:repro`. |
| [#4185](https://github.com/lushly-dev/afd/issues/4185) | bounded 1101 | The specified comparison week ended 2026-12-11. |
| [#2451](https://github.com/lushly-dev/afd/issues/2451) | integrative 1120 | [PR #2449](https://github.com/lushly-dev/afd/pull/2449) added [the codemod](../../scripts/codemods/violet-prefix.mjs). The CI guard is distinct from the alias removal in [#2450](https://github.com/lushly-dev/afd/issues/2450). |
| [#2214](https://github.com/lushly-dev/afd/issues/2214) | integrative 2111 | [The archive](../features/complete/design-decisions/STATUS.md) confirms [#2211](https://github.com/lushly-dev/afd/issues/2211) and [#2213](https://github.com/lushly-dev/afd/issues/2213) landed. Keep standalone and add `risk:medium`. |

### Nine untriaged issues

A tenth report, [#4974](https://github.com/lushly-dev/afd/issues/4974), closed during the audit after a [passing Loam desktop run](https://github.com/lushly-dev/afd/actions/runs/49170977563). It needs no label change.

| Issue | Profile and scores | Disposition |
| --- | --- | --- |
| [#4975](https://github.com/lushly-dev/afd/issues/4975), [#5023](https://github.com/lushly-dev/afd/issues/5023) | integrative 1112 each | Add `needs:repro`. Check the latest scheduled result and existing fixes first. These reports auto-close on a passing schedule. Add `area:umbel` to [#5023](https://github.com/lushly-dev/afd/issues/5023). |
| [#5067](https://github.com/lushly-dev/afd/issues/5067) | integrative 1121 | Add `risk:medium`. The Umbel host lifetime issue belongs under [#4913](https://github.com/lushly-dev/afd/issues/4913). |
| [#5092](https://github.com/lushly-dev/afd/issues/5092) | bounded 1101 | Keep under [#3473](https://github.com/lushly-dev/afd/issues/3473). Verify the applicable quota table before revising probe estimates. |
| [#5103](https://github.com/lushly-dev/afd/issues/5103) | bounded 1010 | Add `risk:medium`. Coordinate with [#4973](https://github.com/lushly-dev/afd/issues/4973) to avoid duplicating Rust validation work. |
| [#4978](https://github.com/lushly-dev/afd/issues/4978) | integrative 2110 | Keep under [#3741](https://github.com/lushly-dev/afd/issues/3741) and add `risk:medium` for the field lifecycle contract. |
| [#4977](https://github.com/lushly-dev/afd/issues/4977) | integrative 2121 | Split compatible declarations from the public event-detail rename. As written add `breaking`, `risk:high` and `needs:approach`. |
| [#4979](https://github.com/lushly-dev/afd/issues/4979), [#4980](https://github.com/lushly-dev/afd/issues/4980) | integrative 2120, 2121 | The overlay event rename and combobox value change alter public behaviour. Add `breaking` and `risk:high`. |

At audit time the [window registry](../../scripts/release/major-windows.json) had no `violet-elements` entry.
The [Violet follow-up](#violet-elements-follow-up-on-2026-12-14-utc) records the new epic and the move. Keep compatible changes under [#3741](https://github.com/lushly-dev/afd/issues/3741). Do not put Violet changes under [#4446](https://github.com/lushly-dev/afd/issues/4446) or open a window.

### Preserve claims and decisions

- [#4925](https://github.com/lushly-dev/afd/issues/4925) and [#4993](https://github.com/lushly-dev/afd/issues/4993) have all their stated prerequisites closed. Remove only `blocked` after
  checking current ownership. `issue-claim.mjs stale` flagged [#4993](https://github.com/lushly-dev/afd/issues/4993) and [#4251](https://github.com/lushly-dev/afd/issues/4251). Neither had an
  open PR on the claimed branch at readback. Confirm the holders’ state before any reassignment.
- [#3104](https://github.com/lushly-dev/afd/issues/3104) can lose `blocked` now that [#1514](https://github.com/lushly-dev/afd/issues/1514) landed. Keep the owner’s public API decision.
  For [#3829](https://github.com/lushly-dev/afd/issues/3829) replace `needs:approach` with `needs:decision`, assign the owner and keep it
  deferred pending a choice about hosted workspaces on desktop.
- [#661](https://github.com/lushly-dev/afd/issues/661) is a closure candidate. The [local suite](../../scripts/affected/suites.generated.mjs)
  includes all three checks in [Loam CI](../../.github/workflows/loam.yml). [#1120](https://github.com/lushly-dev/afd/issues/1120)’s date has
  passed and [#1045](https://github.com/lushly-dev/afd/issues/1045) was fixed in [PR #2194](https://github.com/lushly-dev/afd/pull/2194). Check for later recurrences before retiring the follow-up.
- Do not close [#4569](https://github.com/lushly-dev/afd/issues/4569) or [#4748](https://github.com/lushly-dev/afd/issues/4748) from their merged PR references. The former recurred and the
  latter was reopened after an accidental closure. It still needs usable solo measurements.
- Leave [#851](https://github.com/lushly-dev/afd/issues/851) pending the specified deployment measurement, [#2103](https://github.com/lushly-dev/afd/issues/2103) pending a distinct revocation
  signal and [#889](https://github.com/lushly-dev/afd/issues/889) pending the owner’s runtime-adapter decision. Phase exit alone does not prove
  those conditions. Keep [#2773](https://github.com/lushly-dev/afd/issues/2773) and [#2775](https://github.com/lushly-dev/afd/issues/2775) on their collaboration and W5 dependencies.

### Parent links

These are proposed **real sub-issue links** for unparented work. Recheck scope and parent before
attaching. Preserve any claim. Do not reopen the phase or archive epic a follow-up came from.

| Parent | Candidates | Reason |
| --- | --- | --- |
| [#3396](https://github.com/lushly-dev/afd/issues/3396) | [#858](https://github.com/lushly-dev/afd/issues/858), [#3371](https://github.com/lushly-dev/afd/issues/3371), [#3607](https://github.com/lushly-dev/afd/issues/3607), [#4185](https://github.com/lushly-dev/afd/issues/4185), [#4461](https://github.com/lushly-dev/afd/issues/4461), [#4668](https://github.com/lushly-dev/afd/issues/4668), [#4944](https://github.com/lushly-dev/afd/issues/4944) | Loam measurements, reliability, budgets and mounted views |
| [#4913](https://github.com/lushly-dev/afd/issues/4913) | [#4499](https://github.com/lushly-dev/afd/issues/4499), [#4735](https://github.com/lushly-dev/afd/issues/4735), [#5067](https://github.com/lushly-dev/afd/issues/5067) | Umbel store and host follow-ups |
| [#3473](https://github.com/lushly-dev/afd/issues/3473) | [#4954](https://github.com/lushly-dev/afd/issues/4954) | Mail F8b regression |
| [#2595](https://github.com/lushly-dev/afd/issues/2595) | [#4571](https://github.com/lushly-dev/afd/issues/4571), [#4972](https://github.com/lushly-dev/afd/issues/4972) | Loam OS lane sizing and inspect test |
| [#1549](https://github.com/lushly-dev/afd/issues/1549) | [#1637](https://github.com/lushly-dev/afd/issues/1637), [#4506](https://github.com/lushly-dev/afd/issues/4506) | Factory lane intake and review reporting |

Keep resource subscription ports [#5051](https://github.com/lushly-dev/afd/issues/5051)–[#5053](https://github.com/lushly-dev/afd/issues/5053) as the [plan’s language follow-ups](../features/active/mcp-resource-subscriptions/STATUS.md).
The port work is independent of Loam’s hosted relay. Keep [#4427](https://github.com/lushly-dev/afd/issues/4427) and [#4762](https://github.com/lushly-dev/afd/issues/4762) visible as claimed
follow-ups to closed ordinary issues [#1747](https://github.com/lushly-dev/afd/issues/1747) and [#4359](https://github.com/lushly-dev/afd/issues/4359). Neither is a direct child of a closed epic.

## Tracker links at the time of the audit

For [#1541](https://github.com/lushly-dev/afd/issues/1541), [#1546](https://github.com/lushly-dev/afd/issues/1546), [#1549](https://github.com/lushly-dev/afd/issues/1549), [#1550](https://github.com/lushly-dev/afd/issues/1550), [#3629](https://github.com/lushly-dev/afd/issues/3629), [#4914](https://github.com/lushly-dev/afd/issues/4914) and [#4986](https://github.com/lushly-dev/afd/issues/4986), retain the outcome and plan link and
remove obsolete “now” or “next” text when updating the issue body. For [#3396](https://github.com/lushly-dev/afd/issues/3396) replace the closed
phase filing directions with the [Loam routing instructions](../../endpoints/loam/docs/STATUS.md).
For [#2002](https://github.com/lushly-dev/afd/issues/2002) use the narrowed C1/C3 scope. For [#2006](https://github.com/lushly-dev/afd/issues/2006) record the connected-instance dependency
instead of treating closed [#2004](https://github.com/lushly-dev/afd/issues/2004) as the outstanding work.

At the time of the audit, 22 closed epic bodies still used an earlier stage in one or more plan URLs.
Each missing pathname exists under `docs/features/complete/`. Preserve historical text and
anchors when repairing links. The six open issues [#463](https://github.com/lushly-dev/afd/issues/463), [#1891](https://github.com/lushly-dev/afd/issues/1891), [#1967](https://github.com/lushly-dev/afd/issues/1967), [#1968](https://github.com/lushly-dev/afd/issues/1968), [#2007](https://github.com/lushly-dev/afd/issues/2007) and [#4933](https://github.com/lushly-dev/afd/issues/4933)
have the same problem. [#4933](https://github.com/lushly-dev/afd/issues/4933) already has the corrected link in a comment.

| Closed epic | Current plan or status |
| --- | --- |
| [#1073](https://github.com/lushly-dev/afd/issues/1073) | [patterns/patterns.proposal.md](../features/complete/patterns/patterns.proposal.md) · [patterns/STATUS.md](../features/complete/patterns/STATUS.md) |
| [#1108](https://github.com/lushly-dev/afd/issues/1108) | [design-decisions/STATUS.md](../features/complete/design-decisions/STATUS.md) · [design-decisions/design-decisions.proposal.md](../features/complete/design-decisions/design-decisions.proposal.md) |
| [#1109](https://github.com/lushly-dev/afd/issues/1109) | [screens-from-jobs/STATUS.md](../features/complete/screens-from-jobs/STATUS.md) · [screens-from-jobs/screens-from-jobs.proposal.md](../features/complete/screens-from-jobs/screens-from-jobs.proposal.md) |
| [#1110](https://github.com/lushly-dev/afd/issues/1110) | [pointing/STATUS.md](../features/complete/pointing/STATUS.md) · [pointing/pointing.proposal.md](../features/complete/pointing/pointing.proposal.md) |
| [#1111](https://github.com/lushly-dev/afd/issues/1111) | [scales/STATUS.md](../features/complete/scales/STATUS.md) · [scales/scales.proposal.md](../features/complete/scales/scales.proposal.md) |
| [#1385](https://github.com/lushly-dev/afd/issues/1385) | [agent-first-design/agent-first-design.proposal.md](../features/complete/agent-first-design/agent-first-design.proposal.md) · [agent-first-design/STATUS.md](../features/complete/agent-first-design/STATUS.md) |
| [#1387](https://github.com/lushly-dev/afd/issues/1387) | [test-effectiveness/STATUS.md](../features/complete/test-effectiveness/STATUS.md) |
| [#1548](https://github.com/lushly-dev/afd/issues/1548) | [ideas/STATUS.md](../features/complete/ideas/STATUS.md) |
| [#1551](https://github.com/lushly-dev/afd/issues/1551) | [parity-closure/STATUS.md](../features/complete/parity-closure/STATUS.md) · [python-parity/STATUS.md](../features/complete/python-parity/STATUS.md) |
| [#1552](https://github.com/lushly-dev/afd/issues/1552) | [mcp-authorization/STATUS.md](../features/complete/mcp-authorization/STATUS.md) |
| [#1553](https://github.com/lushly-dev/afd/issues/1553) | [mcp-tasks/STATUS.md](../features/complete/mcp-tasks/STATUS.md) |
| [#1554](https://github.com/lushly-dev/afd/issues/1554) | [mcp-resources-skills/STATUS.md](../features/complete/mcp-resources-skills/STATUS.md) |
| [#1555](https://github.com/lushly-dev/afd/issues/1555) | [output-budgets/STATUS.md](../features/complete/output-budgets/STATUS.md) |
| [#1556](https://github.com/lushly-dev/afd/issues/1556) | [violet-app/STATUS.md](../features/complete/violet-app/STATUS.md) |
| [#1684](https://github.com/lushly-dev/afd/issues/1684) | [disk-hygiene/disk-hygiene.proposal.md](../features/complete/disk-hygiene/disk-hygiene.proposal.md) · [disk-hygiene/STATUS.md](../features/complete/disk-hygiene/STATUS.md) |
| [#1732](https://github.com/lushly-dev/afd/issues/1732) | [architecture-review/STATUS.md](../features/complete/architecture-review/STATUS.md) |
| [#2497](https://github.com/lushly-dev/afd/issues/2497) | [mcp-client-features/STATUS.md](../features/complete/mcp-client-features/STATUS.md) |
| [#2544](https://github.com/lushly-dev/afd/issues/2544) | [agent-first-design/STATUS.md](../features/complete/agent-first-design/STATUS.md) · [agent-first-design/agent-first-design.proposal.md](../features/complete/agent-first-design/agent-first-design.proposal.md) · [agent-first-design/spec.md](../features/complete/agent-first-design/spec.md) |
| [#2672](https://github.com/lushly-dev/afd/issues/2672) | [idempotency-keys/STATUS.md](../features/complete/idempotency-keys/STATUS.md) · [idempotency-keys/idempotency-keys.proposal.md](../features/complete/idempotency-keys/idempotency-keys.proposal.md) |
| [#2677](https://github.com/lushly-dev/afd/issues/2677) | [journal-seams/STATUS.md](../features/complete/journal-seams/STATUS.md) · [journal-seams/journal-seams.proposal.md](../features/complete/journal-seams/journal-seams.proposal.md) |
| [#4141](https://github.com/lushly-dev/afd/issues/4141) | [major-windows/STATUS.md](../features/complete/major-windows/STATUS.md) |
| [#4142](https://github.com/lushly-dev/afd/issues/4142) | [outside-trust/STATUS.md](../features/complete/outside-trust/STATUS.md) |

Three other closed epics lack a full AFD `blob/main` plan link. [#2424](https://github.com/lushly-dev/afd/issues/2424) has a
[verified recovery record](../features/complete/verified-recovery/STATUS.md) and a completed
checklist, with zero direct children. [#1430](https://github.com/lushly-dev/afd/issues/1430) cites [Loam design](../../endpoints/loam/docs/design.md).
[#2684](https://github.com/lushly-dev/afd/issues/2684) contains its launch checklist. Preserve their history without inventing sub-issues.
