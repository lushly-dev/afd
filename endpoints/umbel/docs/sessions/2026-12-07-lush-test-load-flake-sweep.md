# Two tests that failed under load (#4597, #4598)

- Date: 2026-12-07
- Area: every other area
- Branch: `lush/test-load-flake-sweep`, with Loam's
  [#4569](https://github.com/lushly-dev/afd/issues/4569),
  [#4570](https://github.com/lushly-dev/afd/issues/4570) and
  [#4596](https://github.com/lushly-dev/afd/issues/4596) (Loam's session file of the same name)

- **[#4597](https://github.com/lushly-dev/afd/issues/4597):**
  `component_limits::stdout_and_stderr_are_capped_at_64_kib_per_call_and_tagged` tests the 64 KiB
  output cap, not wall time, but its plugin ran under the default 5 s `timeout_ms`, which 400,000
  bytes of output passed at a load of 35. Its plugin now gets 60 s, so only a hang trips it.
- **[#4598](https://github.com/lushly-dev/afd/issues/4598):**
  `import_rollback::snapshot_returns_busy_while_move_lock_held_exclusively` took `move.lock` with
  one `try_lock` straight after `open_space`. `open_space` drops its shared lock before it returns
  (every path takes it through `lock_space_shared`, held for the call), so this is not a leaked
  lock. Rust's `Command` copies the parent's descriptors into the child until exec. So a test in
  the same binary that spawns a process at that moment (`import_rollback` spawns its crash
  children) can hold a copy of the shared lock long enough, on a loaded host, for one `try_lock`
  to see `WouldBlock`. The production lock already waits to a deadline (`lock_file_within`). The
  test now waits up to 10 s, so a lock that `open_space` kept for good still fails it.
