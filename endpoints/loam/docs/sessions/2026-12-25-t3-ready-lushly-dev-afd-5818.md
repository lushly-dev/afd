# A Loam automation delete that runs out of retries is retryable

- Date: 2026-12-25
- Area: phase 7, builder
- Pull request: on `t3/ready-lushly-dev-afd-5818`, for [#5818](https://github.com/lushly-dev/afd/issues/5818)

A delete that lost all eight tries to the automation's runs said to delete it again, but answered `VALIDATION_ERROR`,
not retryable, so a caller that follows the flag gave up.

- **`AUTOMATION_BUSY`, retryable,** is the new code: Loam had none for a write that lost to others. The delete keeps its
  message, its suggestion and its eight tries.
- **The store's other retry loops answer it too** when their tries run out. A settle no longer says its claim was lost,
  a create under the limit no longer says the person holds 50, and a claim's failing notice is no longer dropped in
  silence, so the executor sends it again.
- **No stored data changed.** The comment on `AutomationStateV1` now says that a delete races with a run.

Verified on 2026-12-25 on Linux by `automations/store.test.ts` and `automations/automations.test.ts`, failing first.
