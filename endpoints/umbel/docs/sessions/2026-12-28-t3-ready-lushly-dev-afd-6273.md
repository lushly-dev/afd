# Let store-move --state take the files the host leaves, and finish or refuse cleanly

- Date: 2026-12-28
- Area: phase 6, backends
- Branch: `t3/ready-lushly-dev-afd-6273`

For [#6273](https://github.com/lushly-dev/afd/issues/6273), found by study
[#6236](https://github.com/lushly-dev/afd/issues/6236). Five faults in `endpoints/umbel/src/moves/`:

1. The inventory accepts a space's `move.lock`, `handle.lock` and a `move.json` that records a
   completed, non-aborted retirement. Every other `move.json` is refused, with the step to take.
2. It accepts `state/keys/.rekey.lock` and `state/keys/http.token.generation` beside `http.token`.
   The three are verified and removed with the keys and never enter the shared keyring.
3. Cleanup and staged-unlink recovery also visit the spaces the receipt's file list names, so a
   space removed from `umbel.toml` before a resume leaves nothing behind.
4. `store-move-abort --state` repeats the preflight's sealed-keyring refusal under the locks.
5. A build without `auth` refuses a `usage` sequence above zero. An abort deletes rows but does not
   reset the sequence, so the message then names only the `auth` build as the way on.

The unit tests of `inventory.rs`, which was at the 1,500-line limit, moved to `inventory_tests.rs`.
