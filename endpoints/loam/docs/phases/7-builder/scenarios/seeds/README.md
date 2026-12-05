# Phase 7 seeds

Draft, written with the specification; built in step 4. A scenario names one seed with a `seed:<name>` tag (`kernel/src/scenarios.test.ts:145`); each overlay applies its base first.

| Seed | Base | Holds |
| --- | --- | --- |
| `p7-base` | | One profile in phase 3's local mode with Ada (`per_ada`) and Ben (`per_ben`), both owners; the deployment's apps, `tally` among them; the project `prj_allotment` |
| `p7-self` | `p7-base` | Ada's `readinglog` 1.0.0, published to herself and installed |
| `p7-pending` | `p7-base` | Ben's `seedswap` 1.0.0 offered to the team, pending |
| `p7-approved` | `p7-base` | Ben's `seedswap` 1.0.0 approved and 1.1.0 pending, installed by nobody |
| `p7-installed` | `p7-approved` | `seedswap` 1.0.0 installed by Ada and Ben |
| `p7-d` | `p7-installed` | Ada's `readinglog` 1.0.0 with the document type `readinglog-list` (kit table editor) and the event `readinglog-finished`; `seedswap-offer` marked as an action |
