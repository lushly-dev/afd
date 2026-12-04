# The retrieval benchmark: figures for `fused` and `ideas-ask`

- Date: 2026-12-04
- Area: every other area
- Pull request: [#4128](https://github.com/lushly-dev/afd/pull/4128), on `lush/umbel-bench-fused-figures` (closes [#4038](https://github.com/lushly-dev/afd/issues/4038) and [#4039](https://github.com/lushly-dev/afd/issues/4039))

The dev and held-out runs that [#4064](https://github.com/lushly-dev/afd/pull/4064) and
[#4093](https://github.com/lushly-dev/afd/pull/4093) made possible, from clean checkouts of `main`. The
figures, the binaries and the commands are in
[STATUS](../STATUS.md#retrieval-benchmark). In short:

- **TaPaCo.** The gate passed with both models. On held-out, `fused` with `potion-base-32m` found
  7,313 of 8,000 partners at 5, where words alone had found 6,949 with an earlier build.
- **PAWS-Wiki.** The gate passed with neither model, so `fused` was not served and no held-out run
  was made. The first run with `potion-base-32m` was stopped by a time limit, and was made again by
  itself.
- **Perspectrum.** `ideas-ask`, by words, found a labelled perspective in the first 5 for 348 of 454
  held-out claims.

Two held-out lines go in, in the order the runs were made. The first was set aside while the second
ran, so both name a clean `main`. The README describes that for runs from one `main` commit, and
these are from two, because `ideas-ask`'s harness landed between them. Its reasons still hold:
`held-out-runs.jsonl` did not change on `main` between the two, and neither run showed failures.

Verified 2026-12-04: `cargo test --locked -p umbel-bench`, whose record test holds each line's
SHA-256, and `pnpm check`.
