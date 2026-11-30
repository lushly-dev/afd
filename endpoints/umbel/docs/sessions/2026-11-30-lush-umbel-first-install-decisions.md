# The owner's decisions for the first hosted install

- Date: 2026-11-30
- Area: phase 5, auth and hosted
- Pull request: [#3646](https://github.com/lushly-dev/afd/pull/3646), on `lush/umbel-first-install-decisions`

The [first hosted install plan](../first-hosted-install-plan.md) left five decisions to the owner, F1 to F5, each
with a recommendation. On 2026-11-30 the owner agreed to all five as recommended. This session records them as
[D234](../decisions.md): one binary and one image come forward from phase 7, and that release waits for the
presets and the two-person Ideas test (F1); it is a preview, and D200's collapse stays where D213 put it (F2); the
artifacts are published from one tag, on this repository and in GitHub's container registry (F3); a private idea
in a shared space is not built now (F4); the first team signs in with Better Auth if a released version reports
`acr` and `amr` by then, otherwise with the provider it already has, and the exit walk connects the harnesses the
team uses daily, one of them shown end to end in the guide (F5).

Also changed: D200's row notes the amendment. In the plan, the decisions section, the owner and read-first rows,
the Order paragraph, the Needs cells of R1, I3, G2 and X, the paragraph on the D200 and D213 conflict, step I3's
line and two follow-up rows say what was decided. STATUS.md's overview drops the plan's decisions from the owner's
open ones and is dated 2026-11-30, and phase 7's row in the overview, in the Phases table and in the architecture
names the preview binary and image D234 brings forward.

Reviewed by Claude Opus 5.5 and Gemini 4 Neon, both at high effort; both found places that still spoke of the
decisions as open, the Phases table's phase 7 row among them, and every place found was corrected.

Nothing was built. What the decisions free: step R1, the release specification, can be written. Still the owner's:
which configuration version takes the auth profile keys, which step S0 raises. Not checked when decided: what
`release-approval` needs for the new route, and whether Better Auth 1.8 has left beta.

Verified 2026-11-30: `node scripts/check-doc-lines.mjs`, `node scripts/check-doc-links.mjs` and `pnpm verify`.
