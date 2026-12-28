# Fix five umbel-hook capture, import, export, status and state faults

- Date: 2026-12-28
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-6278`

Fixed all five faults filed in [#6278](https://github.com/lushly-dev/afd/issues/6278) in
`endpoints/umbel/adapters/hook/src/`:

1. Capture (`window::render`) and import (`import::entries_of`, `import::one_line`) now remove NUL
   characters before trimming, splitting and sending, and `import::read_dir` skips and counts
   filenames containing control characters.
2. `window::rfc3339` now matches `chrono::DateTime::parse_from_rfc3339` (Gregorian calendar and
   leap-year bounds, `T`/`t`/space separator, `00..=23` hours, `00..=59` minutes, `00..=60`
   seconds, `Z`/`z` and `+`/`-`/`−` offsets within `±23:59`) without adding `chrono` to
   `umbel-hook`'s dependencies.
3. `export::pages` now rejects missing or non-array `records`, missing, empty or wrong-typed
   `next` (anything other than `null` or a non-empty string), and any repeated cursor across pages
   with `child-failed`, leaving all existing exported files untouched.
4. `umbel-hook status` with any extra argument now prints usage to stderr, exits 2 and leaves
   `last-error.json` untouched.
5. `state::session_file` now stores a session named `last-error` (in any ASCII case) under
   `_<session>.json`, a filename no valid session label can start with, so `clear_error` never
   erases its position.

Updated `endpoints/umbel/docs/phases/3-memory-context/spec.md` (section 10.3 and step 8/9
amendments) and `state.rs` doc comments to match.

Verified 2026-12-28: all six new tests failed on base `e27dc6f19` before the fixes and passed
after (`cargo test --locked --no-fail-fast -p umbel-hook`: 16 unit + 43 integration tests,
`cargo fmt --all --check`, `cargo clippy --locked -p umbel-hook --all-targets -- -D warnings`,
`pnpm check`).
