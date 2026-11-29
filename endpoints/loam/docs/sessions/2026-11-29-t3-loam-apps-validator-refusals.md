# The apps closure without the validator's messages or the refusal mapping

- Date: 2026-11-29
- Area: phase 2, scope and projects (the `apps` budget row)
- Pull request: [#3343](https://github.com/lushly-dev/afd/pull/3343), on `t3/loam-epic-1541-contrast-manifest`, for [#3141](https://github.com/lushly-dev/afd/issues/3141) and [#3143](https://github.com/lushly-dev/afd/issues/3143)

`appsMinified` was 520,755 of 523,000 on `main` at `32b615207`, with D115 ending on 2026-11-30. It is
467,952 now: the page's generated validator is compiled with `messages: false` (-34,199), and
`validator-messages.ts` rebuilds Ajv's message for a refusal from the keyword and params, so refusal
text is unchanged; and the refusal mapping is the manifest's `./refusals` entry, which `loadApps` and
`readOrNotice` import only when a schema refuses (-18,604; the chunk is 19,489, the new
`refusalsMinified` row at 21,400). `readManifest` and `readProjection` keep their synchronous answer.

Verified on 2026-11-29 with the manifest, kernel and web suites, `pnpm -F @lushly-dev/loam-web budget`
after a full build, and `pnpm verify` on Node 26 (its result is on the pull request). Reviewed by
Gemini 4 Neon high and Opus 5.5 high; the second ran 40,000 mutated manifests and projections through
Ajv with and without messages, with no difference in any refusal.

Measured and not taken: one schema set for both validators (111 bytes), `allErrors: false` (1,861,
and refusals that name one finding), `inlineRefs: true` (13,002 larger). Nothing of #3141 or #3143 is
left. #2255, the contrast bug, was held by another session (PR #3321) and was not touched.

CodeQL's open alert 12 (`js/polynomial-redos`, on `main` since 2026-11-25) failed this pull request's
CodeQL check, as it does for any that touches the manifest package: the skill rule's
`path.replace(/\/+$/, '')` backtracks polynomially on a long run of `/` in an untrusted manifest
(16.6 s for 200,000). `lastSegment` in `core-rules.ts` reads the same segment by splitting, and
`core-rules.test.ts` holds it to the old pattern's answers and to linear time.
