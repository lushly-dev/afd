# Set up a local instance, slice 2: `print-settings --merge` and `--workspace`

- Date: 2026-12-02
- Area: every other area
- Pull request: [#3941](https://github.com/lushly-dev/afd/pull/3941), on `t3/umbel-hook-merge-settings` (part of [#3700](https://github.com/lushly-dev/afd/issues/3700))

Slice 2 of the [approach](https://github.com/lushly-dev/afd/issues/3700#issuecomment-7339151451)
as the [owner decided it](https://github.com/lushly-dev/afd/issues/3700#issuecomment-7356587287)
(decisions 2 and 3). `umbel-hook print-settings claude-code` gains `--merge <file>` and
`--workspace <dir>`, and each hook event gains `--workspace <dir>`. `umbel-hook` still prints and
never writes a harness's settings (spec 10.4): the setup skill (slice 3) writes them after a diff,
the person's yes and a backup.

- **`--merge <file>`** reads that one file and prints it with the fragment merged in. Every key and
  hook is kept in the file's order: the hook parses into its own ordered JSON tree, because
  `serde_json`'s `preserve_order` feature would unify across the Umbel workspace and reorder every
  map `umbel-first-party` prints. An entry is appended to its event's list only where no hook there
  runs the same `command`, so a second run prints its input unchanged. The output is written
  afresh with two-space indentation, so a first merge can change formatting (whitespace, how a
  number or an escape is spelt, a repeated key) and no value, except that a number past what a
  64-bit integer or a double holds is rounded. A file that is not JSON, not an object, or whose
  `hooks` is not an object of lists (any event, not only the four it adds to) is
  `settings-invalid`; one it cannot read is `settings-unreadable`. Both exit 1 with a suggestion
  on stderr that holds no path and none of the file's text. A file that does not exist is
  unreadable, and the suggestion says to run without `--merge` and save what it prints.
- **`--workspace <dir>`** on `print-settings` must be absolute and UTF-8, and is written into each
  command. A path with anything other than letters, digits and `/ . _ - + , : @ % =` is
  single-quoted, POSIX style, with `'` written `'\''`, since Claude Code runs a hook's command
  through a shell. On an event it takes precedence over `UMBEL_WORKSPACE`, which keeps working.
  A hook with another workspace is another command, so changing the workspace and merging again
  adds entries beside the old ones; the README says to remove them.

Umbel's README section "Capture sessions with umbel-hook" has a paragraph on both, and
`hook_readme.rs` runs its merge command on an invented settings file with a hook of its own.

Verified 2026-12-02 on Linux: `cargo test -p umbel-hook` (35 integration and 14 unit tests passed,
9 of them in the new `tests/it/settings_merge.rs`), `cargo test -p umbel-first-party --test it
hook_readme` (7 passed), `cargo fmt --all --check` and `cargo clippy --locked -p umbel-hook -p
umbel-first-party --all-targets -- -D warnings` clean. Each of four faults put in one at a time
(no same-command check, no quoting, the variable winning over the flag, a non-object accepted) was
caught by the new tests, and the tree restored after each.

Reviewed 2026-12-02 by Gemini 4 Neon (high) and Opus 5.5 (high), both approving with no blocker.
Four improvements, all taken: an event other than the four the hook adds to that was not a list
passed, though the README said it was refused (now refused, with a test); the README walk compared
the merged command with an unquoted path (now with what `print-settings --workspace` prints); the
docs said a first merge changes only whitespace, when number spellings, escapes and repeated keys
change too (now said); and one doc line was rewrapped. A focused pass on the fixes (Opus 5.5,
medium) approved them and found that a number past what a 64-bit integer or a double holds is
rounded, so the docs now say so; numbers are not kept exact, since `serde_json`'s
`arbitrary_precision` would unify across the workspace.
