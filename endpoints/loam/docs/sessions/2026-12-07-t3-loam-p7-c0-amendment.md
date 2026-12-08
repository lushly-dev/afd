# Phase 7 C0, milestone C's amendment

- Date: 2026-12-07
- Area: phase 7, builder
- Issue: [#4655](https://github.com/lushly-dev/afd/issues/4655), under epic [#4314](https://github.com/lushly-dev/afd/issues/4314)
- Pull request: [#4664](https://github.com/lushly-dev/afd/pull/4664), a draft

Wrote C0, the amendment that makes milestone C exact, into the [phase 7 specification](../phases/7-builder/spec.md#13-milestone-c-decided-here-exact-by-amendment):
13.1's kit document types as `ui.documents` entries with a kit editor and the shell's `document_content`; 13.2's app
events, published on a handler call's own channel, automations with leased claims on every lane, their runs and
`event-ack`; 13.3's `tests/affordance.json` and grade; 13.4's seven commands; 13.5's `ARTIFACT_MANIFEST_KEYS`; sections
9, 16 to 20; and D229 to D234, also in the decision log. The three `milestone-c/` scenarios are exact; the seeds change
with steps 15 and 16 (13.6). The owner answered its two questions on 2026-12-08, each as recommended
([comment](https://github.com/lushly-dev/afd/issues/4314#issuecomment-7508962490)):
[Q13](../phases/7-builder/spec.md#q13-affordance-which-model-grades-a-draft-in-the-shell) (a), the workspace's copilot
provider grades a draft when its prompts or commands change, and
[Q14](../phases/7-builder/spec.md#q14-automations-may-an-artifacts-event-pass-its-payload-to-another-apps-command) (b),
an artifact's event maps constants only, which decides D234.

GPT-6.2 Astra and Claude Opus 5.5, both at high effort, reviewed the first draft and said "revise"; the revision answers
all 33 findings, and a second revision the 8 of a focused pass ([C0's review](../phases/7-builder/spec.md#c0-review-2026-12-07)).

Verified on 2026-12-07: `afd scenario validate`, dry-run `validateScenario` and `scenarioCoverage` over the 13 files
give 89 steps, 0 errors, and the three commands no job calls are the ones 13.6 and D215 name. Nothing is built.
