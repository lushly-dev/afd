# A plan for the first hosted install

- Date: 2026-11-30
- Area: phase 5, auth and hosted
- Pull request: [#3642](https://github.com/lushly-dev/afd/pull/3642), on `lush/umbel-first-install-plan`

Epic [#3622](https://github.com/lushly-dev/afd/issues/3622) had no plan document of its own; its body sent readers
to STATUS.md. This session wrote one, [first-hosted-install-plan.md](../first-hosted-install-plan.md), from the
epic, its six sub-issues ([#3623](https://github.com/lushly-dev/afd/issues/3623) to
[#3628](https://github.com/lushly-dev/afd/issues/3628)) and the documents they cite, read at `fe586d3bc`. It is
documents only: no code was built or run.

What the plan holds: the outcome as five points a deployer can check, the four tracks (sign-in, the release,
Ideas for several people, the guide) with a step table each, the order between them as one graph, five decisions
for the owner with a recommendation each, and what reading the issues together found that none of them says.

What it found:

- The auth profiles specification names configuration version 7 and an unmerged H3; the newest version is 9 and H3
  merged in [#1137](https://github.com/lushly-dev/afd/pull/1137). The plan adds step S0, a recheck of that document,
  before A1 and U1. Which version takes the keys is a question S0 raises, since D219 and D230 read D188 differently.
- D200 collapses every shape to version 1 before the first release, and D213 times the collapse after phase 6's
  exit, which a release ahead of phase 6 cannot satisfy. Decision F2.
- No guide item covers connecting a harness, and the guide's "test provider" is a development dependency a
  deployer cannot install: a library with no binary. Item 9 and decision F5.
- Whether scopes alone keep a colleague from writing in another person's space, and what `verifiedOnly` returns
  under a declared-rule provider, are open; step I1 answers them. Neither was checked in code here.

Also changed: the auth profiles specification's status block gained one line per step (S0, A1 to A3, U1 to U4, E),
as STATUS.md's rule for a specification outside the numbered phases asks, in place of its two sentences saying
nothing was done; STATUS.md's Documents list links the plan and its overview names the plan's five decisions.

Reviewed by Claude Opus 5.5 and Gemini 4 Neon, both at high effort. Their findings changed the plan: the update in
the exit walk no longer needs a second release, the configuration version became a question, step I1b was added
for a host change I1 may ask for, and the decisions were renumbered F1 to F5 to keep clear of the decision log's
O1 to O5.

Verified 2026-11-30: `node scripts/check-doc-lines.mjs` and `pnpm verify --list` for the four changed files, which
plans no workflow suite. Left for the owner: decisions F1 to F5. Left for triage: the six sub-issues, still
`status:triage`, and the three scope additions in the plan's follow-ups.
