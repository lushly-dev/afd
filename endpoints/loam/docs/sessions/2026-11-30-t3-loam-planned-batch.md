# Loam planned batch: trailing slashes, the apps chunk's headroom, high contrast dark and the epic's limit

- Date: 2026-11-30
- Area: every other area
- Pull request: [#3441](https://github.com/lushly-dev/afd/pull/3441), on `t3/loam-planned-batch`

[#3358](https://github.com/lushly-dev/afd/issues/3358): the three remaining trailing-slash strips that
used `/\/+$/` (`cli/src/file-rules.ts`, `cli/src/copilot-key.ts`, `deployment/src/deployment-analysis.ts`)
use a linear `withoutTrailingSlashes`. The helper is in `loam-deployment`'s `tree.ts`, with a copy in
`file-rules.ts`, which keeps no Node.js builtin. A unit in each package holds it to the old pattern's
answers and to linear time on 200,000 slashes.

[#3356](https://github.com/lushly-dev/afd/issues/3356): met by its option (b) with no raise.
`appsMinified` is 468,047 of 523,000 on `main` at `accbe180a`, recorded in phase 2's Follow-ups.

[#3129](https://github.com/lushly-dev/afd/issues/3129): `system` resolves to `high-contrast-dark` under
forced colors or more contrast with a dark color scheme. The appearance setting offers "High contrast
dark" as an explicit choice, beside "High contrast" (the session's call on the issue's decision, made to
match Umbel's person page and the light variant's explicit choice). Forced colors keep a dark high
contrast already chosen. `CSS_THEMES` writes every theme in the tree. The Chromium axe run and the
settings section's theme loop cover it. First paint rose by its blocks, raised under D115 on its last
day: `jsMinified` 359,427 to 361,982, 363,435 with #660 merged (ceiling 364,000), `jsGzip` 107,690 to 108,070, 108,526 with #660 (108,900),
`cssMinified` 11,780 to 14,238 (15,000).

[#3382](https://github.com/lushly-dev/afd/issues/3382): the twelve closed phase 4 follow-ups moved under
phase 4's epic, #1543, and a child epic for work outside a phase,
[#3396](https://github.com/lushly-dev/afd/issues/3396), holds #3358, #3356 and #3382. STATUS.md's filing
rule names both.

Verified 2026-11-30: the kernel's, theme's, chrome's, deployment's and CLI's unit suites, and `budget`.
`pnpm verify` is recorded in the pull request.

Phase 5 step 17 ([#3389](https://github.com/lushly-dev/afd/issues/3389)) runs on its own branch, which
edits its own step line.
