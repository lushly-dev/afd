# What the `apps` chunk holds, and no chunk for the manifest's rules (#867)

- Date: 2026-11-28
- Area: every other area
- Pull request: [#3142](https://github.com/lushly-dev/afd/pull/3142), on `t3/loam-apps-chunk-manifest-review`, for [#867](https://github.com/lushly-dev/afd/issues/867)

Measured `apps` on `main` at `cf2c66201` with `budget.mjs`'s own build and closure. A temporary
copy of the script also dumped each module's rendered length in the closure, and was then
deleted. `appsMinified` is 481,337 of 481,500. A second build put each `loam-manifest` group in
a chunk of its own and measured it minified, glue included:

- the generated Ajv validator, 260,250;
- the shape validator, 23,247;
- the rules, 30,790;
- the schema checks, 16,627;
- the readers, 4,632;
- refusals, facts and catalogs, 22,883.

That is about 358,400 in all. The rest is the kernel's `src/apps/` and classic Zod. The first
figures, split pro rata by rendered length, were off by up to 73% (Neon's review). They are
corrected on the issue, and the table is in
[#867's comment](https://github.com/lushly-dev/afd/issues/867#issuecomment-7250157899) and
phase 2's Follow-ups.

Decided: no split. `loadApps` runs every rule that decides acceptance on every app's manifest,
and that manifest comes across a trust boundary. A rules chunk of its own would load on the same
path, so it saves no bytes for any deployment and adds a request in stage B. First paint holds
none of `apps` either way.

Only the refusal mapping runs when a validator fails, and not otherwise (both reviews). It is
`refusal-map`, `deployment-refusals` and `validator-errors`, 11,068, and most of `facts`.
Deferring it needs a split reader API, so it is
[#3143](https://github.com/lushly-dev/afd/issues/3143), not this change.

A deployment with only mounted apps and no settings schema never runs the schema checks either.
Deferring those would add a request in series for every native or view deployment, so they stay
(Neon's review).

No code or ceiling changed: 2.4's rule lowers a ceiling only under 70%. Filed
[#3141](https://github.com/lushly-dev/afd/issues/3141): shrink the generated validator. A trial
compile with `messages: false` came out about 8% smaller in source, but refusals quote Ajv's
messages.

Verified 2026-11-28 on the Windows machine. `pnpm -F @lushly-dev/loam-web budget --json` passed
every row, the dump's seven chunks sum to the `appsMinified` row exactly, and a build with a
chunk per manifest group gave the figures above.
