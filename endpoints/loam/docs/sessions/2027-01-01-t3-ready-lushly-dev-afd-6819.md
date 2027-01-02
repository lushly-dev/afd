# Checklist editor preserves delayed-add drafts and clears superseded read errors

- Date: 2027-01-01
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-6819`, for [#6819](https://github.com/lushly-dev/afd/issues/6819)

Submitting a checklist item while typing the next draft could erase the new draft when the first
`checklist-item-add` reply arrived, and a successful `checklist-get` refresh after a failed read
left the stale read error in `#status`.

- **Draft preservation in `apps/checklist/src/editor.ts`:** `fieldEdit` increments on every input
  event, non-empty submit clears any prior `aria-invalid`/`aria-describedby` up front, and a
  successful add clears `field.value` only when both `fieldEdit` and `field.value` match what was
  submitted.
- **Read-error recovery in `apps/checklist/src/editor.ts`:** `readErrorTurn` records the turn of a
  read refusal currently shown in `#status` (reset to `0` by any non-read-error `say()`), and a
  newer successful `read()` clears `#status` only when `myTurn > readErrorTurn`, leaving newer
  validation and mutation messages intact.

Verified on 2027-01-01 on Linux by `apps/checklist/test/editor-status.test.ts` (including delayed
add draft preservation, retyped-identical draft preservation, empty-field validation survival, and
read recovery), `pnpm check`, and `@lushly-dev/loam-app-checklist` build, typecheck, coverage tests,
and token lint.
