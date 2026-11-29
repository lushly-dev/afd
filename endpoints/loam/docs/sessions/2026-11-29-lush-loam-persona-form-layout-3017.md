# Loam: the personas form's look (#3017)

- Date: 2026-11-29
- Area: phase 3, identity
- Pull request: [#3354](https://github.com/lushly-dev/afd/pull/3354), on `lush/loam-persona-form-layout`, for [#3017](https://github.com/lushly-dev/afd/issues/3017)'s look

The owner's look at #3121's personas form, in a local build, found main's "Choose an app" landing beside the
account section when a page opens at `/~/account`, and the form's boxed groups at uneven heights. The account
section now hides main's landing itself, and the form sets its fields in one row and its groups in even columns
below, unboxed. Recorded in the specification's status ("After the exit, the personas form's look") with the D115
raise of `accountMinified` to 53,500.

Verified 2026-11-29 on Node 26: `persona.test.ts` (8 of 8, the new case seen red without the fix) and the
`identity/` Chromium suites, `pnpm -F @lushly-dev/loam-web budget`, a checkbox beside a wrapping label measured
at 24 px in a local build, and `pnpm verify`.
