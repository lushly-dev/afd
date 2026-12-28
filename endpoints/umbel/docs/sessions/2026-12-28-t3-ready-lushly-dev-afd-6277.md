# Operator commands on a broken workspace, and a doctor that names the start failure

- Date: 2026-12-28
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-6277`

Fixed the five command-line faults of [#6277](https://github.com/lushly-dev/afd/issues/6277):

1. `store-root-rotate` and `store-keyring-verify` now run directly, as `store-rekey` does, so a
   workspace whose host does not start (a broken required plugin, for example) still rotates its
   root key and verifies a keyring backup. The rotation is journaled where the workspace keeps
   local state, a refused one too unless `journal.record_failures` is off; in a shared deployment
   it now leaves no journal entry, as `store-rekey` never did. The verification is a read, so
   `journal.reads` decides, and by default it writes no journal entry. The rotation itself
   now refuses while a `store-move --state` is in progress, which sealing a host used to do.
2. `init --first-class-tools` takes a command that a person decides on the person page only with
   `--person-page`; the refusal says so and writes nothing.
3. `umbel workspace doctor` adds a failing `host.start`, with the start error and its suggestion,
   when no other check failed and the host did not start.
4. `store restore --keys` passes its value as text, so `2026` stays a file name.
5. `umbel call store-rebind --state` works as `umbel store rebind --state` does.

Each fault has a test that failed before its fix.
