# Windows test fixes with a known cause (#4130, in part)

- Date: 2026-12-06
- Area: every other area
- Pull request: [#4482](https://github.com/lushly-dev/afd/pull/4482), on `t3/bug-sweep-loam-mail-umbel-windows`

Part of [#4130](https://github.com/lushly-dev/afd/issues/4130): the failures whose cause the issue
or the code shows, fixed in the tests. No Windows machine ran them; each still passes on macOS.

- `umbel-hook` `settings_merge`: the tests passed POSIX paths such as `/home/example/umbel-ws`,
  which Windows does not read as absolute, so `--workspace` refused them. They now add a drive on
  Windows (`absolute()`); `:` needs no quoting, so the expected commands keep their shape.
- `umbel-first-party` leak probe 10: on Windows only, a new `-shm`, or an empty `-wal`, of a
  `.sqlite3` database beta already held is allowed, since SQLite's side files can outlive a read's
  connection there; elsewhere the file list stays exact. Any other new file, a missing one or a
  changed size still fails. A unit test
  (`only_a_held_databases_empty_side_files_count_as_unwritten`) pins what counts.
- `umbel-plugin-knowledge` `tasks`: the test's client waits out a 429's `Retry-After` and asks again,
  as a client would, instead of failing when its `tasks/get` polling reaches the token's rate
  limit. Polling and those waits are bounded by elapsed time, two minutes each.
- `loam-os-host` `forward`: the example config's line endings are made `\n` before the replace, and
  the PostgreSQL `password_file` is a TOML literal string, so a Windows path's `\` is not an escape.
  How that Windows tree got CRLF is unconfirmed: `.gitattributes` checks TOML out with LF.

Still open under #4130, with no cause found without Windows: `hook_readme`, `exit_memory`,
`ideas_first_use`'s timed test, the ideas review tests in full runs, and the load-sensitive
`sources-sync` deadlines.

Verified 2026-12-06 on macOS: `cargo test` of `settings_merge` (9), knowledge `tasks` (2),
`leak_probes` and its side-file unit test (2) and loam-os `forward` (16), all passing.
