# Umbel bug sweep: init's --workspace, an Ideas-only doctor, two keyring flakes

- Date: 2026-12-04
- Area: every other area; phase 6, backends (the keyring tests)
- Branch: `t3/umbel-bug-sweep-1`
- Issues: [#4134](https://github.com/lushly-dev/afd/issues/4134),
  [#4217](https://github.com/lushly-dev/afd/issues/4217),
  [#4137](https://github.com/lushly-dev/afd/issues/4137),
  [#4129](https://github.com/lushly-dev/afd/issues/4129); left
  [#4123](https://github.com/lushly-dev/afd/issues/4123) open

**`init --workspace` (#4134).** `init` ignored the global `--workspace` and created the
workspace in the current directory. It now creates it in the directory `--workspace` names,
before or after the verb; given with a positional `<DIR>` that names another directory (compared on
disk when both exist, else as written without `.` and `..`), it is
refused with `INVALID_INPUT`, a suggestion naming both forms, and nothing written. `init`'s help
says so. Test: `init_options::init_creates_the_workspace_that_workspace_names`.

**`stores.lag` on an Ideas-only workspace (#4217).** The check compared every opened space's
index and graph with its store's head, so a space nothing indexes was always behind, and it
suggested `knowledge-index` whether or not the workspace had it. It now compares a space's index with the head only where a loaded instance holds
`index_write` with an allow list naming the space (or `*`), and its graph only where one holds
`graph_write`, so a space nothing indexes is not counted. Its suggestion names only commands
the workspace has: `knowledge-index` where an instance that registers it maintains a lagging
space, `umbel plugin show plugin=<id>` for any other instance that does, and, before the
plugins load (when every space is counted, as before), `knowledge-index` if registered, else
`umbel plugin list`. Test:
`doctor_stores::lag_names_the_instance_that_indexes_and_skips_a_space_nothing_indexes`.

**Keyring eviction flake (#4137).** Cause, from the code and not reproduced: the test gave
instance B a 20 ms reload interval, and the idle reaper drops every cached key 20 ms after the
last generation check by design (the memory-erasure bound). Loading epoch 2 from PostgreSQL and
SoftHSM can take longer on a loaded runner, so epoch 1 was gone before the test asserted it was
cached. Instance B now has a 600 s interval and the test forces the generation check it means
to test, and asserts epoch 2 survives it, which it did not check before. No product change.

**In-flight lock cleanup flake (#4129).** Cause, from the code and not reproduced: dropping the
dedicated lock-holding client only closes its socket; the server backend releases its session
advisory locks when it exits, a moment later, so `resume_pending_destructions` could still find
them held and clean fewer than two. The test now waits for the holder's backend pid to leave
`pg_stat_activity` before resuming. No product change.

**Left open: #4123.** `JournalRange.last` is not in the Rust `afd` crate yet: #1597's branch
(`fleet/1597-journal-range-last`, PR #3686 closed for the lane to reopen) has not landed, so the
segmented sink has nothing to honour. It waits for #1597.

Verified 2026-12-04 on ghostwheel (umask 022, `-j 8`): `cargo test --test it -- doctor_stores
init_options` (16 passed); `cargo test -p umbel-store-postgres --test it` for the two keyring
tests on PostgreSQL 16 with SoftHSM (2 passed). The flakes were not reproduced under load, per
the no-load rule for ghostwheel.

**Landed outside the lane (2026-12-05).** The factory lane was many hours from this entry, so the
owner approved shipping it as a normal pull request, and the lane dropped `t3/umbel-bug-sweep-1`.
Its review (Opus 5.5 high and Gemini 4 Neon high) led to these changes:
- `stores.lag` matches allow lists with the store services' own `allows`;
- it names only the revisions it counts;
- its pass names the spaces it did not compare;
- the per-space decision and the suggestion are unit-tested, including the pre-load path.

`init` now resolves each path through its longest existing ancestor, so a symlink or a spelling
the file system folds decides for the part that exists, and keeps a `..` after a bare drive prefix. Both keyring instances
use a 600 s interval. `store-check`'s matching `store.revisions` warning is
[#4319](https://github.com/lushly-dev/afd/issues/4319).
