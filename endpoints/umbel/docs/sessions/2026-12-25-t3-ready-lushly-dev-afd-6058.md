# Restarting a moved PostgreSQL workspace after host key rotation

- Date: 2026-12-25
- Area: phase 6, backends
- Branch: `t3/ready-lushly-dev-afd-6058`

For [#6058](https://github.com/lushly-dev/afd/issues/6058), startup looks up the full
`move-receipt:<move_id>` row name in the sealed anchor. A staged rotation supersedes the
receipt only when its keys are live. A temporary keyring failure reaches the caller.
Startup still checks the live keys against the sealed anchor.

On 2026-12-25, the three `state_move::move_receipt_` tests in `umbel-store-postgres` and
the extended `deployment::store_move_state_migrates_all_stores_verifies_deletes_local_and_enables_shared`
test in `umbel` failed before the fix and passed after it on PostgreSQL 16. The deployment
test rotates keys from a peer and restarts the workspace with its cutover marker intact.
