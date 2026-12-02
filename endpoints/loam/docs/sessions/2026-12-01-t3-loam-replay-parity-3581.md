# Full copilot session and mounted-preview replay parity (#3581)

- Date: 2026-12-01
- Area: phase 5, copilot and mounted approvals
- Pull request: on `t3/loam-replay-parity-1`, for [#3581](https://github.com/lushly-dev/afd/issues/3581)

Phase 5 exit follow-up addressing the 2026-11-22 step 4 and step 5 replay parity rows in
`endpoints/loam/docs/phases/5-copilot/spec.md#follow-ups`:

1. **Copilot options in `replayKernel`:** `ReplayKernelOptions` in
   `endpoints/loam/packages/kernel/src/testing.ts` now accepts `copilot?: CopilotOptionsV1` and
   passes it into `createKernelParts`. When `options.copilot` is supplied, `copilot-session-start`
   and `copilot-provider-list` execute against the recording's copilot options instead of answering
   from the record, verifying provider parity and creating `copilot-session` rows in the replay
   store. Callers that omit `options.copilot` keep the previous recorded-answer behavior.
2. **Taint, `copilot-outcome-labels`, and `copilotSession` in `gated`:** `testing.ts` now includes
   `entry.context?.copilotSession !== undefined` alongside `entry.context?.trace !== undefined` in
   `gated` so hosted-copilot entries without a `trace` still traverse the middleware chain. For
   confirmed runs answered from the record (`singleConfirmed` / settled group runs), `replayKernel`
   invokes `internals.recordTaint` (`CopilotParts.recordTaint` -> `taint.record`) so both
   `copilot-session.taint` and `copilot-outcome-labels` are rebuilt faithfully in replay.
3. **Mounted confirmation previews and changed-preview reshow transitions:** `prompt-settle`
   (`BOOT_ONLY`) now accepts a standalone `preview` payload (`{ id, person, command, preview, fresh?, at? }`).
   - Raising an inbox confirmation with a mounted preview journals `prompt-settle { preview }` so
     replay stages the preview before the outer call runs and attaches it to the rebuilt confirmation
     row.
   - A changed-preview reshow (`MOUNT_PREVIEW_CHANGED`) journals `prompt-settle { preview: { id, fresh, person, command, preview, at } }`;
     replay credits the reshow from the matching recorded `MOUNT_PREVIEW_CHANGED` confirmed run via
     `internals.recordedReshow` and atomically withdraws the old row and raises the replacement row
     with its exact recorded timestamp and `changed: true` preview.

Verified on 2026-12-01 with new tests in `endpoints/loam/packages/kernel/src/copilot/replay-gates.test.ts`
and `@lushly-dev/loam-web budget` (all ceilings green, no ceiling raises).
