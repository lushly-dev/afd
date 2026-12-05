# The first hosted install's exit walk (step X)

- Date: 2026-12-05
- Area: phase 5, auth and hosted
- Pull request: [#4258](https://github.com/lushly-dev/afd/pull/4258), on `lush/umbel-first-install-x` ([#3626](https://github.com/lushly-dev/afd/issues/3626), epic [#3622](https://github.com/lushly-dev/afd/issues/3622))

Step X of the [first hosted install plan](../first-hosted-install-plan.md): a reader with no checkout
and no prior context follows [the guide](../first-hosted-install.md) on a clean machine and reaches
the five points of the outcome. The reader was a fresh agent briefed only with the guide's GitHub
address, told not to read the repository, and given G2's throwaway Better Auth 1.8.0-beta.12 server
as "the team's provider". It wrote its own agent from section 9. It ran on ghostwheel on 2026-12-05
(UTC), each part in its own container on one private Docker network (`debian:trixie-slim` for Umbel,
`node:24-slim` for the provider and agents), with a throwaway CA for `idp.x.test` and
`umbel.x.test`, and removed everything afterwards.

All five points were reached. The release `0.1.0-preview.0` was checksum-verified and served over
in-process TLS; the doctor was healthy (52 pass, 4 warn) with the `better-auth` preset; two spaces
each readable by the other; each person's agent got an `at+jwt` EdDSA token with all three scopes,
captured two ideas, staged and applied a review at `verified` after approving on the person page
with a passkey, asked in both spaces (two ideas; one with `verifiedOnly`), and was refused
`FORBIDDEN` capturing or staging in the other's space. A backup (577395 bytes, 12 files, 2 spaces)
and the update to R2's candidate from run 47457449203 followed; store versions were unchanged (no
migration), the doctor was healthy on the candidate, and after a fresh sign-in the affirmed ideas
still came back under `verifiedOnly`.

Where the guide was wrong, fixed in the same pull request: section 9 named the MCP TypeScript SDK
1.32.2 as the agent, but it speaks MCP only to `2025-11-25`, so `ideas-review-apply` fails
`CONFIRMATION_REQUIRED` through it; the reader found the `2026-07-28` request and retry shape by
trial, and the guide now gives it. The SDK's `auth()` takes the read-only advertised scope unless
passed one. Section 4 lacked the call order (stage needs `version`; stage and apply go through
`afd-call`). Nits: `init`'s quoted output was stale; `curl` and `sudo` on a bare image; the
`records.standing` warning was not described; no way to read store versions or tell two builds with
the same `--version` apart; section 3.1's snippet lacked `secret` and `database`, and its note on
the signed `oauth_query` claimed a client plugin adds it, which neither G2 nor X ran.

Raised [#4251](https://github.com/lushly-dev/afd/issues/4251): `workspace backup` succeeds with a
server still writing. [#4217](https://github.com/lushly-dev/afd/issues/4217) (`stores.lag` on an
Ideas-only workspace) was seen again; the factory's `t3/umbel-bug-sweep-1` branch holds its claim. Still not run: an
off-the-shelf harness, a released Better Auth 1.8, a real provider deployment, a store migration
during an update, item 6's restore and item 8 (moving a local instance's records).
