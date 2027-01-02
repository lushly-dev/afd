# Measure RESULTS_LIMITED inside memory-show output budget

- Date: 2027-01-02
- Area: every other area
- Branch: `t3/ready-lushly-dev-afd-6816`

For [#6816](https://github.com/lushly-dev/afd/issues/6816), `memory-show` now adds its
`RESULTS_LIMITED` warning inside the `budget::fit_count` builder so the measured response
includes the warning instead of exceeding the output budget after shortening history.

On 2027-01-02 I ran the following checks from `endpoints/umbel`.

```sh
cargo fmt --all --check
cargo clippy --locked -p umbel-plugin-memory --all-targets -- -D warnings
cargo test --no-fail-fast --locked -p umbel-plugin-memory
```

The new `remember::show_history_accounts_for_limited_warning_in_output_budget` test failed on
`main` with `OUTPUT_BUDGET_EXCEEDED` (`6051` bytes over `5956`) at the two-version boundary
and passed after the fix, along with the full `umbel-plugin-memory` crate suite (139 integration
tests passed).
