# The rest of #4130 on Windows: three test fixes and one product cause

- Date: 2026-12-07
- Area: every other area
- Pull request: on `t3/umbel-windows-4130-rest`

The second half of [#4130](https://github.com/lushly-dev/afd/issues/4130), after #4482. A session on
Hero (Windows 11) ran the affected tests alone and in full runs, before and after each fix.

- `umbel-first-party` `hook_readme`: the README's `~/umbel-ws` expands to `<home>/umbel-ws`, which
  on Windows names the same folder as `home.join("umbel-ws")` but is spelled with `/` where the join
  has `\`, and the merged commands compare as text. The test takes the workspace from the merge
  command's own words and checks it names that folder. Changing the shared README helper instead
  broke `ideas_first_use`'s README test, so it was left alone.
- `loam-os` `forward` store-show: #4482 wrote the PostgreSQL `password_file` as a TOML literal, but
  the workspace refuses any `\` in a file path, so the fixture now writes it with `/`.
- `loam-os` `forward` `the_binary_sends_its_calls_to_its_own_serve`: the debug `loam-os.exe`
  overflowed MSVC's default 1 MiB main-thread stack (exit -1073741571) on `call machine-list`; a
  copy with 2 MiB answered. `build.rs` links the binary with the 8 MiB stack Linux and macOS give,
  on Windows only. Which frames use it was not measured.
- `exit_memory` already passed with #4482's leak-probe change; it calls the same probe.

The remaining failures share one product cause: on Windows the embedded store opens a SQLite
connection per operation (#3810, for #3738), so plugin calls such as `ideas-capture` run past the
25 s deadline. Pooling on Windows cut staging 500 proposals from 51.6 s to 16.7 s. Filed as
[#4520](https://github.com/lushly-dev/afd/issues/4520), with the timings; the timed tests stay as
they are, since they show a slowdown a user would hit. The `sources-sync` timeouts did not
reproduce: their calls finished late in a full run, but no test failed. The store crates' Windows
test failures are #4065. #4130 stays open until the timed tests pass on Windows, through #4520.

Verified on Windows 11 (Hero), 2026-12-07: the 12 README tests (the `readme` filter), loam-os's
whole suite, loam-desktop's five steps. On macOS: `hook_readme` (7) and loam-os `forward` (16),
both passing, and `cargo fmt --check` for both workspaces.
