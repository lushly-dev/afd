# The engine keeps a secret call off tape in afd-server

- Date: 2026-11-29
- Area: every other area
- Pull request: [#3106](https://github.com/lushly-dev/afd/pull/3106), on `t3/bug-sweep-afd-server-1`, for [#3093](https://github.com/lushly-dev/afd/issues/3093)

`afd-server`'s execution engine now runs a call to a command declaring `secret` off every
recording parent's tape itself (`journal-off-tape.ts`), with a secret scope each recorder checks
and a count of the off-tape calls running below each tape. The kernel's direct registry bundles
the engine, so first paint and the kernel grow.

Under D115, `budget.mjs` raises first paint's JavaScript from 356,500 to 357,400 (356,948), its
gzip from 106,600 to 107,100 (106,876), and `@lushly-dev/loam-kernel` alone from 169,100 to
170,500 (170,039), each with its reason beside it. Measured on 2026-11-29 with
`pnpm -F @lushly-dev/loam-web budget` after a full build, on `c232c84d6` with `main` at
`a19b708e1` merged; CI's first-paint test measured the same 356,948.
