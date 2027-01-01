# Leaving One-offs while its documents load

- Date: 2026-12-31
- Area: every other area
- Issue: [#6562](https://github.com/lushly-dev/afd/issues/6562) on `t3/ready-lushly-dev-afd-6562`

The project list clears the open project. If the documents module finishes loading after
that, the old home now stops before asking the card to read the project's ID.

On December 31, holding the first documents response until the list returned reproduced
the null `id` error on `622a4b266`. The stack led to `DocumentsCard.#ask`. With the fix,
the One-offs test in `scope/project-hub.test.ts` passed 20 of 20 Chromium runs on a busy
CPU, including the sign-out checks. The web bundle passed `pnpm -F @lushly-dev/loam-web budget`
with no limit changes.
