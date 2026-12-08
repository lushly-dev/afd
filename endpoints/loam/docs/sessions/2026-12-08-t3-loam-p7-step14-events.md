# 2026-12-08: phase 7 step 14, declarations and app events

Issue [#4687](https://github.com/lushly-dev/afd/issues/4687), epic [#4314](https://github.com/lushly-dev/afd/issues/4314), branch `t3/loam-p7-step14-events` from `main` at `42d9b5f`.

## What was built

- **Manifest version 5** serves 13.1's kit document types and 13.2's `ui.automations`, both refused under versions 1 to 4 (`VERSION_FIVE_KEYS`). `app-manifest.v5.json` gains `documentEditor`, whose one key of `element`, `resource` and `kit` is held by `minProperties` and `maxProperties` (cheaper in Ajv's generated validator than `oneOf`), and `automations` with `automationTrigger`. `document-rules.ts` holds the flat schema (`flatSchemaProblem`) and the kit type's refused keys; `automation-rules.ts` the triggers and actions.
- **The builder** holds an artifact to 13.5's keys and each `row_schema` and trigger `schema` to the identifier rule; 11.2's rename also renames `ui.documents[].id`, `ui.automations.actions` and `tests/affordance.json`'s `expect`.
- **Publishing (D230)**: `ctx.events.publish` in the native, frame and worker contexts, `dev.loam/event` on the call's channel, written by `app-event-append` (`kernel/src/apps/app-events.ts`) when the call succeeds.
- **`event-ack` (D232)**: `event_cursor` per consumer, and `event-list`'s `consumer` and `since: 'acked'`.

## Decided with the coordinator

- A hosted lane keeps no app event stream before step 16, so a publish there is `EVENT_STREAM_UNAVAILABLE`, its suggestion naming step 16, which now moves the append to the server (spec 14.13 and section 20's row 16).

## Review

Opus 5.5 high and GPT-6.2 Astra high reviewed the first commit: 26 findings, one blocker both found (two publishes started together lost the first event). The fixes, each with a test, are in spec 14.13's "What the review changed"; two are filed as [#4690](https://github.com/lushly-dev/afd/issues/4690), the rates across tabs and a replay of a call older than the kept stream.

## Sizes

The generated validator for the new schema costs about 9,500 bytes of `apps`. The coordinator approved loading the publish checks and the append lazily (the `app-events` chunk, 5,078 bytes, ceiling 5,090) and raising `appsMinified` from 523,000 to 528,570 (measured 528,473), and kept the schema closed at every depth ([approval](https://github.com/lushly-dev/afd/issues/4314#issuecomment-7515786700)). `late` grows by about 2,080 bytes, which #4681's planned headroom (spec 14.12, merged) covers, so it is not raised (spec 14.13).

## Follow-ups

[#4690](https://github.com/lushly-dev/afd/issues/4690), and two rows in the specification's follow-ups: the desktop's packed-manifest gates for the new version 5 keys, and where an app calls `event-ack` from.
