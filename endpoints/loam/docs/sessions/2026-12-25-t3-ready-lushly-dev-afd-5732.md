# A project summary that cannot be called with `{}` is refused

- Date: 2026-12-25
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-5732`, for [#5732](https://github.com/lushly-dev/afd/issues/5732)

The manifest reader looked only at a `required` list at the root of the input schema when `ui.project_summary` named a
command, so one that needs input in another way was accepted and its row could only show an error. `summaryRules` now
asks `needsInput`, as `ui.new` does. `minProperties`, an `allOf` branch or every `anyOf` or `oneOf` branch that needs a
property, and a `oneOf` that `{}` meets twice are refused with `MANIFEST_SUMMARY_INVALID`, as [7.7](../phases/2-scope-projects/spec.md#77-project-summary) already says.

Verified on 2026-12-25 on Linux by `packages/manifest/src/summary-needs-input.test.ts`, whose refusals fail
without the change; `needs-input.test.ts` covers each form of `needsInput` itself.
