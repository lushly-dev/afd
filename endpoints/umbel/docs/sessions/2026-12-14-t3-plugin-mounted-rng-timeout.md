# Give Umbel plugin_mounted Node RNG test startup headroom (#5179)

- Date: 2026-12-14
- Area: the plugin contract, worlds and the component journal
- Pull request: [#5201](https://github.com/lushly-dev/afd/pull/5201), on `t3/plugin-mounted-rng-timeout`

Closes [#5179](https://github.com/lushly-dev/afd/issues/5179).

- Reproduced the native Windows startup timeout in
  `plugin_mounted::a_mounted_node_server_that_uses_os_randomness_starts_under_the_cleared_environment`
  (`endpoints/umbel/tests/it/plugin_mounted.rs`): under parallel single-core contention (16 CPU
  burners + 24 concurrent test processes), 21/24 runs panicked at `open(dir.path()).unwrap()` with
  `PLUGIN_LOAD_FAILED` (`no completed handshake within connect_timeout_ms (10000 ms)`).
- Configured `connect_timeout_ms = umbel::workspace::caps::CONNECT_TIMEOUT_MS` (60,000 ms) on both
  `noderng` fixture workspaces (happy path and the Windows `SystemRoot = ""` diagnostic check),
  matching the #5122 / #5139 fixture-headroom pattern while leaving production defaults
  (`CONNECT_TIMEOUT_MS = 10_000` ms) and caps unchanged and preserving every cleared-environment
  and `SystemRoot` assertion.
- Re-ran the same contention harness (0/72 `connect_timeout_ms` timeouts across 3x24 single-core
  runs and 0/72 across 3x24 four-core runs; 5/5 full `plugin_mounted::` parallel runs passing
  37/37). Under extreme oversubscription, a separate pre-existing diagnostic race surfaced at
  `EXIT_WAIT` (500 ms in `client.rs:48`) where `broken` drained stderr before the process handle
  signalled exit; left untouched per the constraint to leave production timeouts unchanged.

Verified 2026-12-14 on Windows with Node 26.13.1: `pnpm check` (31/31 passed in the clean
delivery checkout, including repo-wide `biome check .` and `check:skills`), `cargo fmt --all --check`,
`cargo clippy --locked -p umbel --all-targets -- -D warnings`,
`cargo clippy --locked -p umbel-plugin-hello --features mounted --all-targets -- -D warnings`,
`cargo test --locked -p umbel --lib plugins::mounted` (25/25), and 5x
`cargo test --locked -p umbel --test it -- plugin_mounted::` (37/37 each). `pnpm verify` preflight
stopped on missing `openssl` (for `loam.yml`), `wasm32-wasip2` is not installed locally, and
`umbel --lib` outside `plugins::mounted` hit 9 unrelated local Windows `%TEMP%` ACL failures
(inherited extra SIDs on this workstation); full `umbel.yml` (including `Umbel (Windows, host)`,
`wasm32-wasip2`, and PostgreSQL backends), `umbel-release-build.yml`, `loam.yml`, and
`specimen.yml` run in CI.
