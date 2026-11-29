# Phase 5 step 11: the erasure sweep

- Date: 2026-11-29
- Area: phase 5, auth and hosted
- Pull request: [#3226](https://github.com/lushly-dev/afd/pull/3226), on `lush/umbel-p5-erasure-sweep`

Built section 8.5 of the phase 5 specification (D120, owner decision 11). A forget or an erase now
appends the ids it removed to a per-space erasure log in `memory.sqlite3`. It is written in the
transaction that removes the erased rows, and the roll-forward, the reindex and the read of the log
finish a removal a crash interrupted. Each instance keeps its own progress through the log, so an
instance that was disabled, is new, or was restored from a copy sweeps what it has not seen. The
rebuild of a restored copy logs every tombstone again.

The host sweeps the knowledge plugin's instances alone. It does so at open, after a call that
erased memory, and before each command that reads drafts. Each time it calls the plugin's
`erasure_sweep` itself with `CallContext.host_task`. That is an SDK trait method, so no surface,
batch, pipeline or registry call reaches it. Under the task, four record services serve only the
instance's own `proposal` records, whatever their access set, plus the clock; every other service
is refused. Progress is recorded only after a successful sweep. A sweep that fails refuses the
next draft read with `STORE_BUSY`, retryable, which names no erasure. The host logs a typed
receipt of four counts, then checkpoints the space's document store. The knowledge plugin's sweep
is phase 4's 9.1 redaction of every unapplied draft citing an erased id. A drafted proposal's
sources are read again once it is stored, which closes the window between its check and its
insert.

The first version used per-instance notices. Two independent reviews (GPT-6.2 Astra and Claude
Opus, both `high`) found ten and three blockers in it. All are fixed in the design above:

- the crash window between the key file's commit and the next writer;
- a draft inserted as its source was swept;
- a purge overwriting a forget's marker;
- a disabled instance;
- a restore;
- the lane's record services outside the bound;
- any plugin opting in;
- an erasure-naming refusal on every call;
- a person's decision spent before the refusal;
- a log that kept plugin-supplied fields.

The specification's "Amendments from step 11" records the twelve choices. The three follow-ups
that named step 11 concern the hosted leak tests, so they now name step 12 (#3196). The new
follow-ups are trimming the log, archives in phase 6 step 6, and the trait's place in store traits
version 3.

Verified 2026-11-29 on macOS:

- `store-embedded`'s `memory_outbox` tests (8) pass;
- `umbel`'s `host_redaction` tests (7) pass, as do its `erasure_log` log test and the drain's unit
  tests;
- the knowledge plugin's whole suite (283) passes.

The first version's crash test failed without the roll-forward's write, and `host_redaction`
failed without the host task's bound. The wider suites and `pnpm verify` are recorded in the pull
request.
