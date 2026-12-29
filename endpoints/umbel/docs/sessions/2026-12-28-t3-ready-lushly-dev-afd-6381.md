# Give the doctor time to reach the workspace lock

- Date: 2026-12-28
- Area: every other area
- Branch: `t3/ready-lushly-dev-afd-6381`

For [#6381](https://github.com/lushly-dev/afd/issues/6381), the test holds the lock for five
seconds so a slow start still leaves the doctor waiting over a second. The ten-second timeout
and the checks for a warning, a timeout failure and a free lock are unchanged.

On 2026-12-28 I ran the following check from `endpoints/umbel`.

```sh
cargo test --locked -p umbel --test it -- \
  doctor::state_lock_warns_after_a_second_and_fails_after_the_timeout --exact
```

A temporary one-second delay before the doctor ran made the original test report Pass instead
of Warn. The revised test passed with the same delay. Temporarily disabling the warning made
it fail as expected.
