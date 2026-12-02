# Auth profiles rechecked against main (step S0)

- Date: 2026-11-30
- Area: phase 5, auth and hosted
- Pull request: [#3703](https://github.com/lushly-dev/afd/pull/3703), on `lush/umbel-auth-profiles-s0`

Step S0 of the [first hosted install plan](../first-hosted-install-plan.md), the first pull request of
[#3624](https://github.com/lushly-dev/afd/issues/3624): the [auth profiles specification](../phases/5-auth-hosted/auth-profiles.spec.md)
was last verified on 2026-11-12, and its steps A1 to U4 are about to be built from it.

Every `file:line` it cites was traced from `b25d2870` to `main` at `51f70e1ba` by a script that compared the cited
lines at both commits, then each moved or changed one was read by hand. Recorded as the specification's
[amendments from step S0](../phases/5-auth-hosted/auth-profiles.spec.md#amendments-from-step-s0), a table by
section, with the text left as written:

- most citations moved with no change to what they cite;
- AFD's Rust builders return `AuthConfigError` since #3437, not `String`;
- step H3 moved the decision's level into two `level()` functions that derive it, so U3 must store it;
- step 10 added an `embedder` assurance level;
- Python now has an authorization verifier, so step A4 is added for it, and four test loaders read the cases;
- memory confirmation, built after the specification, cannot hold a `declared` level as it stands (below);
- Umbel's tests live under `tests/it/`;
- H3 has merged, so U3 needs only U1;
- the command is `umbel workspace doctor`.

The specification's open question was which configuration version takes its new keys. The owner was given both
precedents (D219's version 7 and D230's newest version) and what each costs, and decided version 9; recorded as
[D236](../decisions.md), which amends D188's version line for these keys. The specification also gained two follow-up
rows: `better-auth`'s confirmation against a real deployment has no step, since step E covers Entra only; and
whether a `declared` login confirms memory. The owner decided that on 2026-12-01, given both choices: it does, as
D187 says, with a memory envelope at version 4 ([D237](../decisions.md)).

The plan now says the question was answered, and that phase 5's exit was met (the owner confirmed it the same day,
#3666, and #3415 closed). Nothing was built. Verified 2026-11-30: `node scripts/check-doc-lines.mjs`,
`node scripts/check-doc-links.mjs` and `pnpm verify`.
