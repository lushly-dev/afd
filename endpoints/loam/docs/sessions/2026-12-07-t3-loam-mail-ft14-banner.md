# Mail F-T14: wait for the start-up banner, not only the server file

- Date: 2026-12-07
- Area: every other area
- Pull request: [#4566](https://github.com/lushly-dev/afd/pull/4566), on `t3/loam-mail-ft14-banner`

[#4309](https://github.com/lushly-dev/afd/issues/4309): the merge lane twice saw
`ft14_test_world_seeds_mail_f_base_releases_store_and_logs_received` fail with "missing test build
banner: []" and pass on retry. `serve` writes `server.json`, which `running()` reads, and starts its
worker before it announces the banner and "serving on", so the test, which waited only for
`running()` and then read the announcements once, could read them before either line. The test now
waits for both `server.json` and the "serving on" line, which `serve` announces after the banner,
and says so if that line never comes.

Proved on macOS 2026-12-07: with a 300 ms sleep put in `serve` before the banner (removed again),
the old test failed at its banner assertion with the issue's message and the new one passed. Without
it, the file's 8 tests pass with `--features test-doubles`; `cargo fmt --check` and clippy are clean.
