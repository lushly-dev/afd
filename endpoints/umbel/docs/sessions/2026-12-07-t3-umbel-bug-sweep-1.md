# Umbel bug sweep: store tests, busy waits and the limit window cache (#4438, #4504, #4505, #4422)

- Date: 2026-12-07
- Area: every other area
- Pull request: [#4577](https://github.com/lushly-dev/afd/pull/4577), on `t3/umbel-bug-sweep-1`

- #4438: the instance-cache sweep flake was the forked-descriptor `flock` that #4483 fixed: the
  failed run predates it, and the failure landed beside tests that spawn `mkfifo`. A new test
  clones the sweep's lock descriptor as a forked child would; it fails on the close-only sweep and
  passes on `main`. The dead sibling is read-only, so `.owner.lock` survives a failed removal
  whatever order the directory lists its entries in.
- #4504: every SQLite busy wait in `umbel-store-embedded` goes through `busy::set_busy_timeout`,
  which caps it at SQLite's `i32` milliseconds; a source scan refuses any other call.
- #4505: the open-inode retained-snapshot test is renamed for what it proves (a legacy
  `moved.json` is refused on sight). A portable test retires a space with a signed record while a
  snapshot is retained and shows `Retired` turn to `Corrupt` once the record's MAC is tampered.
  Not run on Windows here.
- #4422 (left open): 15 bursts on Linux (shadow-1, PostgreSQL 16) collapsed after about 45 to 60
  seconds of bursting, to 53 to 107 cmd/s. Statement logs showed the limit window cache dropping a
  key's verified rows whenever a purge's fold missed its delete generation, so each reader then
  re-fetched and re-verified the whole window (7 to 8k rows). The cache now drops only the
  watermark: full-window fetches fell from 531 to 14 in the same run. What remains on a loaded host
  is per-call work that grows with the window, and every 30 s keyring reload still re-verifies it.
