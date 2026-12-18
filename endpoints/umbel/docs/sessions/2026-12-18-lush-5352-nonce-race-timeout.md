# Give the shared nonce race test time to open its store (#5352)

- Date: 2026-12-18
- Area: every other area
- Pull request: [#5379](https://github.com/lushly-dev/afd/pull/5379), on `lush/5352-nonce-race-timeout`

`shared::nonces::tests::concurrent_spends_across_handles_admit_exactly_one` failed once in
`Umbel (Windows, host)` with `Timeout { store: "nonces" }`. Its 4 handles contend to create the
file and to spend, with a 1 s lock timeout, on a runner where neighbouring one-handle tests
finished about 2 s apart. The log does not say whether the WAL switch or a spend timed out; the
store fails closed on either, as designed. The race test now sets a 60 s lock timeout on each
handle. It asserts who wins, not how long a lock wait may be, and
`a_held_store_times_out_and_spends_nothing` still covers the timeout. The store is unchanged.

Verified 2026-12-18 on Windows. With another connection holding the new file exclusively for
2.5 s (a temporary change, not kept), the test failed with the same error at 1 s and passed at
60 s. `cargo test -p umbel --lib shared::` passed 84 of 84. The CI flake itself, which needs a
loaded runner, was not reproduced.
