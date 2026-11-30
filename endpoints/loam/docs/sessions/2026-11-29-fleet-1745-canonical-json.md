# The journal uses afd-core's one canonical JSON

- Date: 2026-11-29
- Area: every other area
- Pull request: opened by the lane, on `fleet/1745-canonical-json`, for [#1745](https://github.com/lushly-dev/afd/issues/1745)

`afd-core`'s journal context digest and `afd-server`'s journal context-field cap now use
`afd-core`'s strict canonical JSON (`canonical-json.ts`) instead of a key-sorting copy of their
own, so a fix or a new value type is made once. The kernel's direct registry bundles the journal,
so first paint and the kernel grow by the encoder.

`budget.mjs` raises first paint's JavaScript from 366,000 to 366,500 (366,430), its gzip from
109,700 to 109,900 (109,829) and `@lushly-dev/loam-kernel` alone from 177,600 to 178,300
(178,231), each with its reason beside it, and `ceiling-amendments.mjs` records all three under the
owner's growth rule of 2026-11-30, so the raises stand after D115 ended. Re-measured on 2026-12-05,
after the branch was rebased, with `pnpm -F @lushly-dev/loam-web budget` after a build of
`@lushly-dev/loam-web...`, against 365,984 / 109,662 / 177,567 with the same build of `main` at
`ab1ca2993`. The amendment is
[phase 0's 8.1, "Amendment for #1745"](../phases/0-kernel-chrome/spec.md#amendment-for-1745-one-canonical-json-in-the-journal).
