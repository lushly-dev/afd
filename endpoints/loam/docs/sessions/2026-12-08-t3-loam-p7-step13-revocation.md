# 2026-12-08: phase 7 step 13, revocation

Issue [#4706](https://github.com/lushly-dev/afd/issues/4706), epic [#4314](https://github.com/lushly-dev/afd/issues/4314), branch `t3/loam-p7-step13-revocation` from `main` at `9f61d06`.

## What was built

- **`app-revoke`**: the server handler in `team-server.ts`, in the serial queue, reading the caller again (10.2); in the browser, `team.ts`'s definition and `revoke.ts`'s answer, which adds the versions it names to `app_team_revoked` and stops their installs at once, through `route()`'s after-answer hook, and in a replay from the entry's recorded answer.
- **`app-revoke-self`** for a self version never offered, or declined or withdrawn.
- **The settle's revocation (10.6)**: the snapshot's revoked versions join `app_team_revoked`; each install the store now holds revoked drains (new calls refused, views closed, the worker ended after the last running call), and each installer but the publisher is told once.
- **`APP_TEAM_STALE` (10.5)**: `app_team_stale`, written when a snapshot is refused for its size and lifted only by a snapshot fetched after it (the `staleSince` stamp), stops team installs and the self install of an offered version.
- **The apps runtime** stops an install now or by draining, keeps its commands registered and refusing by name, takes them out of the palette's and every copilot's lists, and loads a stopped install with no worker.
- **The Team view's Revoke**, with a reason and a confirmation that names what stops; `p7-team-installed` registered.

## Checks

P7-B4's units (`kernel/src/builder/revoke.test.ts`, 18 cases), its hosted case (`web/test/hosted/builder-team.test.ts`), the 60-second refresh (`web/src/auth-refresh.test.ts`), P7-B1's approve racing revoke, P7-B2's rest and the `revoke-a-version` scenario pass. With steps 11 and 12, those are milestone B's checks, so milestone B is met.

## Review

Opus 5.5 high and GPT-6.2 Astra high (the trust review) reviewed the change: 20 findings, one blocker both found (a revocation did not reach the browser's other tabs over the same store). The fixes, with a test for each defect but three judged by reading, are in the specification's [as built by step 13](../phases/7-builder/spec.md#as-built-by-step-13): each call's admission reads the stop again, a stopped install's port reaches nothing, the stale stamp is never reused, the stops come before the notices, and the copy shows what this browser knows revoked.

Declined: Opus's modal confirmation for the Team view's Revoke. The form is the confirmation step: Revoke opens it, it names what stops, and only its own "Revoke for everyone" button sends, so a modal would add bytes to `stage-team`, already over its ceiling, for no second check.

A focused pass (Opus 5.5 high) found fix 1 partial: after `app-revoke-self`, another tab over the same store kept its open view, its palette listing and its port's grant calls until one of the app's own commands ran, since the self revocation changes no server generation and that tab's refreshes skipped the settle. Now every refresh applies the stops, and each call through an install's port reads its stop from the store. Its improvements were taken too: `app_team_revoked` keeps the revocation's `by` and `reason`, `stopOf` reads the copy by key, and the `offered` mark's test asserts the stop before any command runs.

## Sizes

`late-hosted` rose from 16,300 to 16,450 (measured 16,346) under the coordinator's standing rule. `apps` (529,533 of 528,680) and `stage-team` (9,095 of 8,025) passed theirs by more than 200 bytes; the coordinator approved 529,640 and 9,200 ([decision](https://github.com/lushly-dev/afd/issues/4314#issuecomment-7532807804), spec 14.16).

## Follow-ups

The automations case of P7-B4 is step 16's, as 10.6 says.
